// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE33 (MAIN-RULING :21293) NOT-APPLICABLE rows, mounted: the server refuses a stale memory correction with 400
// {error: "This memory changed. Refresh and try again."} (server/memory/settings.ts:502, MEMORY_VERSION_CONFLICT). Memory
// settings, the learned chip, and the Learning screen's memory Edit each show their own fixed line for it, never the
// server's "Refresh" words. Only the HTTP boundary (`api`) is mocked.
import { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api, useStore: () => ({ state: { bots: [], groups: [], appSettingsAnchor: null, config: {} }, dispatch: vi.fn() }) }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));

import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { en } from "@/locales";
import { chipHandlers, rememberedItemFromFrame } from "@/lib/learned-chips";
import { MemorySettings } from "./MemorySettings";
import { LearnedChip } from "./LearnedChip";
import { LearningSettings } from "./LearningSettings";

const SERVER = "This memory changed. Refresh and try again.";
// The real store api's throw (src/state/store.tsx): the body's error becomes the message, status and body ride along.
const stale = () => Object.assign(new Error(SERVER), { status: 400, body: { error: SERVER } });
const record = { id: "rec-1", version: 3, scopeId: "scope-1", kind: "fact", text: "Prefers short replies", assertion: "owner-statement", state: "active", ownerPinned: false, validFrom: 1_700_000_000_000, validTo: null };
const status = { mode: "active", held: false, capture: "on", recall: "on", storedMode: "active", policyRevision: 1, deletionEpoch: 0, model: { state: "ready", bytesDownloaded: 0, totalBytes: 0, revision: "r", model: "m" }, semantic: { state: "ready", done: 0, total: 0 }, records: { candidate: 0, active: 1, archived: 0, superseded: 0, deleted: 0 }, backlog: { pending: 0, deferred: 0, failed: 0, leased: 0, oldestQueuedAt: null }, deletion: { pending: 0 }, workerError: null, scopes: [{ id: "scope-1", kind: "global", ownerKey: "", label: "Shared notes" }], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] }, classificationEvolution: null, procedureEvolution: null };

let clean: () => void;
let sent: Array<Record<string, unknown>>;
beforeEach(() => { clean = installDOMHarness(); api.mockReset(); sent = []; });
afterEach(() => clean());

/** Every POST /api/memory/action body is recorded; "correct" is refused as stale, the rest answer from `reads`. */
function boundary(reads: (path: string, body: Record<string, unknown> | null) => unknown) {
  api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : null;
    if (path === "/api/memory/action" && body) sent.push(body);
    if (body?.action === "correct") throw stale();
    return reads(path, body);
  });
}
function button(root: HTMLElement, label: string) {
  const found = [...root.querySelectorAll<HTMLButtonElement>("button")].find(item => item.textContent?.trim() === label);
  if (!found) throw new Error(`no ${label} button`);
  return found;
}
function type(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}
const press = async (target: HTMLElement) => { await act(async () => { target.click(); }); await settle(); await settle(); await settle(); };
const corrections = () => sent.filter(body => body.action === "correct");

it("SE33 N/A Memory settings: a stale correction from the review shows the generic line, never Refresh", async () => {
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") return { records: [record], scopeIds: ["scope-1"] };
    if (body?.action === "inspect") return { record, evidence: [], lineage: [] };
    return null;
  });
  const view = mount(createElement(MemorySettings, {}));
  await settle(); await settle(); await settle();
  await press(button(view.container, en["memorySettings.openMemory"]));
  await press(button(view.container, en["memorySettings.inspect"]));
  const review = view.container.querySelector<HTMLElement>("[data-memory-detail-id=rec-1]")!;
  expect(review).not.toBeNull();
  type(review.querySelector("textarea")!, "Prefers very short replies");
  await press(button(review, en["memoryReview.saveCorrection"]));
  expect(corrections()).toEqual([{ action: "correct", id: "rec-1", version: 3, text: "Prefers very short replies" }]);
  const shown = view.container.querySelector("[data-action-error] span")?.textContent;
  expect(shown).toBe("That did not go through. Nothing was changed.");
  expect(shown).toBe(en["memoryReview.error.generic"]);
  // This page does carry its own "Refresh memory" header button (MemorySettings.tsx:296) and other Refresh words, so the
  // witness is the refusal's line (with its Retry) and the review it came from, not the whole page.
  expect(view.container.querySelector("[data-action-error]")?.textContent).not.toMatch(/Refresh/);
  expect(review.textContent).not.toMatch(/Refresh/);
});

it("SE33 N/A learned chip: a stale memory Edit shows the chip's failed line, never Refresh", async () => {
  boundary(() => null);
  const parsed = rememberedItemFromFrame({ botId: "bot-1", threadId: "thread-1", eventId: "ev-1", replyMessageId: "msg-1", text: "Prefers short replies", template: 1, recordId: "rec-1", recordVersion: 3 })!;
  const view = mount(createElement(LearnedChip, { botName: "Helper", items: [parsed.item], handlers: chipHandlers(api, "bot-1"), now: 1_700_000_000_000 }));
  await press(view.container.querySelector<HTMLElement>("[data-learned-focus=chip]")!);
  await press(button(view.container, en["learnedChip.edit"]));
  type(view.container.querySelector<HTMLInputElement>("[data-testid=learned-chip] input")!, "Prefers very short replies");
  await press(button(view.container, en["learnedChip.save"]));
  expect(corrections()).toEqual([{ action: "correct", id: "rec-1", version: 3, text: "Prefers very short replies" }]);
  const shown = view.container.querySelector("[data-testid=learned-chip] [role=status]")?.textContent;
  expect(shown).toBe("That did not save. Try again.");
  expect(shown).toBe(en["learnedChip.failed"]);
  expect(view.container.textContent).not.toMatch(/Refresh/);
});

it("SE33 N/A Learning screen: a stale memory Edit shows the save line, never Refresh", async () => {
  const event = { id: "ev-1", kind: "activated", record_id: "rec-1", record_version: 3, created_at: 1_700_000_000_000, undone_at: null, kept_at: null, record: { id: "rec-1", version: 3, state: "active", text: "Prefers short replies" }, scopeLabel: "Shared notes", source: null };
  boundary((path, body) => {
    if (body?.action === "learning-history") return { events: [event], nextCursor: null };
    if (path === "/api/memory/status") return { mode: "active" };
    if (path === "/api/bots/bot-1/learning") return { settings: { enabled: true }, revision: 1, readiness: { ready: false } };
    if (path === "/api/bots/bot-1/lessons") return { lessons: [], revision: 1 };
    return {};
  });
  const view = mount(createElement(LearningSettings, { bot: { id: "bot-1", name: "Helper" } as never }));
  await settle(); await settle();
  await press(view.container.querySelector<HTMLElement>("[data-learning-focus='medit:rec-1']")!);
  const row = view.container.querySelector<HTMLElement>("[data-learning-row=rec-1]")!;
  type(row.querySelector("input")!, "Prefers very short replies");
  await press(button(row, en["learningScreen.save"]));
  expect(corrections()).toEqual([{ action: "correct", id: "rec-1", version: 3, text: "Prefers very short replies" }]);
  const shown = view.container.querySelector("[data-testid=learning-settings] p[role=status]")?.textContent;
  expect(shown).toBe("Could not save that. Try again.");
  expect(shown).toBe(en["learningScreen.error.save"]);
  expect(view.container.textContent).not.toMatch(/Refresh/);
});
