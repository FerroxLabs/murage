// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE33 (MAIN-RULING :21293), mounted: a room's "What this chat remembers" panel. An Edit or Forget that met a newer copy
// of the memory (server/memory/settings.ts:502, answered 400 "This memory changed. Refresh and try again.") reads the memories
// again and says so; the panel has no Refresh, so those words never show. A failure that is not stale keeps its own words, and a
// re-read that fails makes no "reloaded" claim.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api, useStore: () => ({ state: {}, dispatch: vi.fn() }) }));

import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { errorSentence } from "@/lib/memory-review";
import { MemorySection } from "./ChannelDetailsPanel";

const CHANGED = "This changed elsewhere, so it was reloaded. Try again.";
const SERVER = "This memory changed. Refresh and try again.";
let clean: () => void;
beforeEach(() => { clean = installDOMHarness(); api.mockReset(); });
afterEach(() => clean());

const record = (version: number, text: string) => ({ id: "r-1", version, scopeId: "sc-1", kind: "fact", text, assertion: "owner-statement", state: "active", ownerPinned: false, validFrom: 1, validTo: null, createdAt: 1 });

function button(root: HTMLElement, label: string) {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
}
const ACTS = {
  correct: async (root: HTMLElement) => {
    button(root, "Edit").click(); await settle();
    const field = root.querySelector<HTMLTextAreaElement>("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "The team meets on Monday");
    field.dispatchEvent(new Event("input", { bubbles: true })); await settle();
    button(root, "Save").click();
  },
  forget: async (root: HTMLElement) => { button(root, "Forget").click(); },
};

// The server's stale answers: correct -> 400 (server/memory/settings.ts:502), forget -> 409 MEMORY_CHANGED (server/memory/forget.ts:50).
const STALE = { correct: { status: 400, error: SERVER }, forget: { status: 409, error: "MEMORY_CHANGED" } } as const;
async function write(action: keyof typeof ACTS, { error = STALE[action].error as string, status = STALE[action].status as number, after = record(2, "The team meets on Friday"), rereadFails = false, gone = false } = {}) {
  let refused = false;
  api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/memory/status") return { scopes: [{ id: "sc-1", kind: "room", ownerKey: "g-1" }] };
    const body = JSON.parse(init?.body ?? "{}") as { action?: string };
    if (body.action === "list") {
      if (refused && rereadFails) throw Object.assign(new Error("Could not read the memories."), { status: 503 });
      return { records: refused && gone ? [] : [refused ? after : record(1, "The team meets on Tuesday")] };
    }
    if (body.action === action) { refused = true; throw Object.assign(new Error(error), { status, body: { error } }); }
    throw new Error(`unexpected ${path} ${body.action}`);
  });
  const view = mount(createElement(MemorySection, { group: { id: "g-1", name: "Team", memberIds: [] } as never }));
  await settle(); await settle();
  expect(view.container.textContent).toContain("The team meets on Tuesday");
  await act(async () => { await ACTS[action](view.container); });
  await settle(); await settle(); await settle();
  return view.container.textContent ?? "";
}

it.each(["correct", "forget"] as const)("SE33 settings.ts:502 %s on a memory that changed elsewhere re-reads and says so, never Refresh", async action => {
  const text = await write(action);
  expect(text).not.toContain(SERVER);
  expect(text).toContain("The team meets on Friday");
  expect(text).toContain(CHANGED);
});

it("SE33 a failure that is not stale (the memory did not move) keeps its own words and makes no reloaded claim", async () => {
  const text = await write("correct", { error: "The evidence for this memory is no longer available.", after: record(1, "The team meets on Tuesday") });
  expect(text).toContain("The evidence for this memory is no longer available.");
  expect(text).not.toContain(CHANGED);
});

it("SE33 a re-read that fails after the stale write makes no reloaded claim", async () => {
  const text = await write("forget", { rereadFails: true });
  expect(text).not.toContain(CHANGED);
  expect(text).not.toContain(SERVER);
  expect(text).toContain("Could not read the memories.");
});

it("SE33 a Forget whose reply was lost (the memory is gone because it was forgotten) makes no changed-elsewhere claim", async () => {
  const text = await write("forget", { error: "Reconnecting to Murage.", status: 503, gone: true });
  expect(text).not.toContain(CHANGED);
});

const success = "Forgotten wherever the same words were found. Check the bot's notebook for other wording.";
const pendingCopy = { done: false, pending: ["rescue-copy"], rescueCopies: [{ place: "archive-rescue-2026", date: "2026-01-02" }, { place: "memcore.db.corrupt-1740000000000" }] };
const result = (root: HTMLElement) => ({
  pending: root.textContent?.includes("A forget isn't finished"),
  folder: root.textContent?.includes("archive-rescue-2026"),
  file: root.textContent?.includes("memcore.db.corrupt-1740000000000"),
  finished: root.textContent?.includes("Forgotten.") || root.textContent?.includes(success),
});
const remaining = { pending: true, folder: true, file: true, finished: false };

async function roomForget(answer: object) {
  let removed = false;
  api.mockImplementation(async (path: string, init?: { body?: string }) => {
    if (path === "/api/memory/status") return { scopes: [{ id: "sc-1", kind: "room", ownerKey: "g-1" }] };
    const body = JSON.parse(init?.body ?? "{}");
    if (body.action === "list") return { records: removed ? [] : [record(1, "The team meets on Tuesday")] };
    if (body.action === "forget" && body.id === "r-1") { removed = true; return answer; }
    throw new Error("unexpected memory action");
  });
  const view = mount(createElement(MemorySection, { group: { id: "g-1", name: "Team", memberIds: [] } as never }));
  await settle(); await settle();
  await act(async () => { await ACTS.forget(view.container); });
  await settle(); await settle();
  expect(removed).toBe(true);
  return view.container;
}

it("H130-room the room memory action names pending copies after reloading the removed record", async () => {
  expect(result(await roomForget(pendingCopy)), "H130-room").toEqual(remaining);
});

it("room memory explains a completed Forget", async () => {
  expect((await roomForget({ status: "excluded", derivedCleanup: "complete" })).textContent).toContain(success);
});

it("room memory never reports success while derived cleanup is pending", async () => {
  const view = await roomForget({ status: "excluded", derivedCleanup: "pending", pending: ["legacy-notes-held"] });
  expect(view.textContent).toContain("A forget isn't finished");
  expect(view.textContent).not.toContain(success);
});

it("the memory review card tells the owner the scope of a confirmed Forget", async () => {
  const { MemoryReview } = await import("./MemoryReview");
  const onAction = vi.fn();
  const view = mount(createElement(MemoryReview, {
    inspection: { record: record(1, "The team meets on Tuesday"), evidence: [], lineage: [] } as never,
    audiences: [], busy: false, onAction, onClose: vi.fn(),
  }));
  await act(async () => { view.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
  await act(async () => { button(view.container, "Forget memory").click(); });
  expect(onAction).toHaveBeenCalledWith({ action: "forget", kind: "record", id: "r-1", revision: 1 }, success);
});

it("H130-undo Undo in Learn about me names pending copies instead of claiming success", async () => {
  const { LearnAboutMe } = await import("./LearnAboutMe");
  const request = vi.fn(async (body: { action: string }) => body.action === "remember" ? { record: { id: "r-1" } } : pendingCopy);
  const view = mount(createElement(LearnAboutMe, { desktop: true, memoryActive: true, request, initialReview: { provider: "chatgpt", text: "PREFERENCES\nShort answers" } }));
  await settle();
  await act(async () => { button(view.container, "Keep").click(); });
  await settle();
  await act(async () => { button(view.container, "Undo").click(); });
  await settle();
  expect(request).toHaveBeenLastCalledWith({ action: "forget", kind: "record", id: "r-1" });
  expect(result(view.container), "H130-undo").toEqual(remaining);
});

it.each([false, true])("a Forget that left a notebook to clean says the Memory page's sentence, never the server's code (re-read fails: %s)", async rereadFails => {
  const code = "MEMORY_NOTEBOOK_NOT_CLEANED";
  const text = await write("forget", { error: code, status: 503, gone: true, rereadFails });
  expect(text).not.toContain(code);
  expect(text).toContain(errorSentence(new Error(code)));
  if (!rereadFails) expect(text).not.toContain("The team meets on Tuesday");
});

it("a failed notebook reread shows both problems without claiming the room is empty", async () => {
  const error = "MEMORY_NOTEBOOK_NOT_CLEANED";
  const text = await write("forget", { error, status: 503, rereadFails: true });
  expect(text).toContain(errorSentence(new Error(error)));
  expect(text).toContain("Could not read the memories.");
  expect(text).not.toMatch(/Nothing is remembered|Nothing has been kept|Reading…/);
});
