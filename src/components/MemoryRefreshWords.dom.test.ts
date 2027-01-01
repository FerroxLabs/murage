// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE33 (MAIN-RULING :21293) NOT-APPLICABLE rows, mounted: the server refuses a stale memory correction with 400
// {error: "This memory changed. Refresh and try again."} (server/memory/settings.ts:502, MEMORY_VERSION_CONFLICT). Memory
// settings, the learned chip, and the Learning screen's memory Edit each show their own fixed line for it, never the
// server's "Refresh" words. Only the HTTP boundary (`api`) is mocked.
import React, { act, createElement } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkReloadedText, draftCases, tryDraftSave } from "@/testing/memory-drafts";

const { api, dispatch } = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", () => ({ api, useStoreIfAny: () => null, visibleMessages: (bot: any) => bot.messages, useStore: () => ({ state: { bots: [{ id: "bot-1", threadId: "thread-1", messages: [{ id: "older", role: "bot", kind: "text" }, { id: "reply", role: "bot", kind: "text" }] }], groups: [{ threadId: "room", messages: [{ id: "reply", role: "bot", kind: "text", from: { botId: "bot-1" } }] }], appSettingsAnchor: null, config: {} }, dispatch }) }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));

import { installDOMHarness, mount, settle } from "@/testing/dom-harness";
import { en } from "@/locales";
import { chipHandlers, rememberedItemFromFrame, useThreadChips, useRoomChips } from "@/lib/learned-chips";
import { MemorySettings } from "./MemorySettings";
import { LearnedChip } from "./LearnedChip";
import { ChipsProvider, MessageChip } from "./MessageChip";
import { LearningSettings } from "./LearningSettings";

const SERVER = "This memory changed. Refresh and try again.";
// The real store api's throw (src/state/store.tsx): the body's error becomes the message, status and body ride along.
const stale = () => Object.assign(new Error(SERVER), { status: 400, body: { error: SERVER } });
const record = { id: "rec-1", version: 3, scopeId: "scope-1", kind: "fact", text: "Prefers short replies", assertion: "owner-statement", state: "active", ownerPinned: false, validFrom: 1_700_000_000_000, validTo: null };
const status = { mode: "active", held: false, capture: "on", recall: "on", storedMode: "active", policyRevision: 1, deletionEpoch: 0, model: { state: "ready", bytesDownloaded: 0, totalBytes: 0, revision: "r", model: "m" }, semantic: { state: "ready", done: 0, total: 0 }, records: { candidate: 0, active: 1, archived: 0, superseded: 0, deleted: 0 }, backlog: { pending: 0, deferred: 0, failed: 0, leased: 0, oldestQueuedAt: null }, deletion: { pending: 0 }, workerError: null, scopes: [{ id: "scope-1", kind: "global", ownerKey: "", label: "Shared notes" }], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] }, classificationEvolution: null, procedureEvolution: null };

let clean: () => void;
let sent: Array<Record<string, unknown>>;
beforeEach(() => { vi.stubGlobal("CSS", { escape: (name: string) => name }); clean = installDOMHarness(); api.mockReset(); dispatch.mockReset(); sent = []; });
afterEach(() => { clean(); vi.unstubAllGlobals(); });

/** Every POST /api/memory/action body is recorded; "correct" is refused as stale, the rest answer from `reads`. */
function boundary(reads: (path: string, body: Record<string, unknown> | null) => unknown, refused: () => Error = stale) {
  api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) as Record<string, unknown> : null;
    if (path === "/api/memory/action" && body) sent.push(body);
    if (body?.action === "correct") throw refused();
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
  await tapAction(view.container, /^(Change|Edit)$/);
  type(view.container.querySelector<HTMLInputElement>("[data-testid=learned-chip] input")!, "Prefers very short replies");
  await press(button(view.container, en["learnedChip.save"]));
  expect(corrections()).toEqual([{ action: "correct", id: "rec-1", version: 3, text: "Prefers very short replies" }]);
  const shown = view.container.querySelector("[data-testid=learned-chip] [role=alert]")?.textContent;
  expect(shown ?? "").toContain("Could not check whether this was saved.");
  expect(view.container.querySelector<HTMLInputElement>("[data-testid=learned-chip] input")?.value).toBe("Prefers very short replies");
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

it.each(["offline", "conflict"])("R3 correction survives %s", async outcome => {
  const fact = { ...record, id: "fact-" + outcome };
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") return { records: [fact] };
    if (body?.action === "inspect") {
      if (corrections().length && outcome === "offline") throw new Error("offline");
      if (body.version === 3) return { record: fact, evidence: [], lineage: [] };
      if (body.version === 4) return { record: { ...fact, version: 4, text: "Other version" }, evidence: [], lineage: [] };
      throw new Error("MEMORY_NOT_FOUND");
    }
    return null;
  });
  const { container } = mount(createElement(MemorySettings, {}));
  await settle(); await settle();
  await press(button(container, en["memorySettings.openMemory"]));
  await press(button(container, "Inspect memory"));
  const box = () => container.querySelector<HTMLTextAreaElement>("[data-memory-detail-id] textarea");
  await act(async () => type(box()!, "Unfinished words"));
  await press(button(container, "Save correction"));
  expect([corrections().length, box()?.value]).toEqual([1, "Unfinished words"]);
});

it("R3 deleted inspection without lineage still draws", async () => {
  const { MemoryReview } = await import("./MemoryReview");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const draw = () => renderToStaticMarkup(createElement(MemoryReview, {
    inspection: { record: { ...record, state: "deleted", text: "" }, evidence: [], earlier: [], correction: null } as never,
    audiences: [], onClose: () => {}, onAction: async () => {},
  }));
  expect(draw).not.toThrow();
  expect(draw()).toContain("Forgotten");
});

it("R3 lost Forget removes learning history before reload answers", async () => {
  const { default: MemorySection } = await import("./MemorySection");
  let gone = false;
  const event = { id: "entry", kind: "activated", record_id: record.id, record_version: 3, created_at: 1, undone_at: null, kept_at: null, record, scopeLabel: "Shared notes", source: null };
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "learning-history") return gone ? new Promise(() => {}) : { events: [event], nextCursor: null };
    if (body?.action === "list") return { records: gone ? [] : [record] };
    if (body?.action === "inspect") return { record: gone ? { ...record, state: "deleted", text: "" } : record, evidence: [], lineage: [] };
    if (body?.action === "forget") { gone = true; throw new Error("offline"); }
    return null;
  });
  const { container } = mount(createElement(MemorySection, {}));
  await settle(); await settle(); await settle();
  const history = () => container.querySelector('[aria-label="' + en["memoryPage.history.listLabel"] + '"]')?.textContent;
  expect(history()).toContain(record.text);
  await press(button(container, en["memorySettings.openMemory"]));
  await press(button(container, "Inspect memory"));
  await press(container.querySelector<HTMLInputElement>("[data-memory-detail-id] input[type=checkbox]")!);
  await press(button(container, "Forget memory"));
  expect([gone, history()?.includes(record.text), sent.filter(body => body.action === "learning-history").length > 1]).toEqual([true, false, true]);
  expect(container.textContent).toContain(en["memoryPanel.forget.unsureText"]);
});

it("R3 refused Everything Retry never restores pre-Forget rows", async () => {
  let refused = 0, gone = false, finish!: () => void;
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") {
      if (body.view) { refused++; throw stale(); }
      return { records: gone ? [{ ...record, id: "remaining", text: "Other fact" }] : [record] };
    }
    if (body?.action === "inspect") return { record, evidence: [], lineage: [] };
    if (body?.action === "forget") return new Promise(resolve => { finish = () => { gone = true; resolve({ status: "excluded" }); }; });
    return null;
  });
  const reader = mount(createElement(MemorySettings, { botId: "first" })).container;
  const writer = mount(createElement(MemorySettings, { botId: "second" })).container;
  await settle(); await settle();
  await press(button(writer, "Inspect memory"));
  await press(writer.querySelector<HTMLInputElement>("[data-memory-detail-id] input[type=checkbox]")!);
  await press(button(writer, "Forget memory"));
  const control = [...reader.querySelectorAll("label")].find(label => label.textContent === "Everything, including working notes")!.querySelector("input")!;
  await press(control);
  expect(reader.textContent).toContain(record.text);
  await act(async () => finish()); await settle();
  expect(reader.textContent).toContain("Other fact");
  await press(button(reader, "Retry"));
  expect([refused, reader.textContent?.includes(record.text), reader.textContent?.includes("Other fact"), control.checked]).toEqual([2, false, true, false]);
});

it("R4 import Retry belongs to the original preview", async () => {
  const papers = ["one", "two"].map(section => ({ kind: "section", section }));
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") return { records: [record] };
    if (body?.action === "import-inventory") return { selections: papers, issues: [], links: [] };
    if (body?.action === "import-preview") {
      const [{ section }] = body.selections as typeof papers;
      return { previewId: section, items: [{ path: section, text: section }], expiresAt: Date.now() + 60000 };
    }
    if (body?.action === "import-commit") {
      if (sent.filter(item => item.action === "import-commit").length === 1) throw stale();
      return { imported: 1, skipped: 0, originals: 1 };
    }
  });
  const { container } = mount(createElement(MemorySettings, {}));
  await settle(); await settle();
  await press(button(container, "Import notes"));
  await press(button(container, "Find existing notebooks"));
  const [a, b] = container.querySelectorAll<HTMLInputElement>("#memory-import-panel input[type=checkbox]");
  await press(a); await press(button(container, "Preview selected notebooks"));
  await press(button(container, "Import selected notes"));
  await press(a); await press(b); await press(button(container, "Preview selected notebooks"));
  await press(container.querySelector<HTMLElement>('[aria-labelledby="memory-track-imports"]')!);
  await press(button(container, "Retry"));
  const commits = sent.filter(item => item.action === "import-commit");
  expect([commits.map(item => [item.previewId, item.track]), container.querySelector('[aria-label="Import preview"]')?.textContent?.includes("two")]).toEqual([[["one", false], ["one", false]], true]);
});

it("R4 partial Forget never returns a notebook draft", async () => {
  const notebook = { ...record, id: "chunk", text: "Blue paper\nGreen ink", assertion: "unverified-import" };
  const fact = { ...record, id: "ink", text: "Green ink" };
  let current = notebook;
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") return { records: current === notebook ? [current, fact] : [current] };
    if (body?.action === "inspect") return { record: body.id === fact.id ? fact : current, evidence: [], lineage: [] };
    if (body?.action === "forget") { current = { ...notebook, version: 4, text: "Blue paper" }; return {}; }
  });
  const view = mount(createElement(MemorySettings, { botId: "first" }));
  const detail = () => view.container.querySelector<HTMLTextAreaElement>("[data-memory-detail-id] textarea")!;
  const inspect = (id: string) => press(view.container.querySelector<HTMLButtonElement>('[data-memory-id="' + id + '"] button')!);
  await settle(); await settle(); await inspect("chunk");
  await act(async () => type(detail(), "White paper\nGreen ink"));
  await inspect("ink");
  await press(view.container.querySelector<HTMLInputElement>("[data-memory-detail-id] input[type=checkbox]")!);
  await press(button(view.container, "Forget memory"));
  view.rerender(null); view.rerender(createElement(MemorySettings, { botId: "first" }));
  await settle(); await settle(); await inspect("chunk");
  await press(button(view.container, "Save correction"));
  expect([detail()?.value, corrections().length, view.container.textContent?.includes(en["memoryReview.error.conflict"])]).toEqual(["Blue paper", 0, false]);
});

it.each([false, true])("R6 Settings partial Forget with typing %s", async typed => {
  const notebook = { ...record, id: "chunk", text: "Blue paper\nGreen ink", assertion: "unverified-import" };
  const fact = { ...record, id: "ink", text: "Green ink" };
  let current = notebook;
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") return { records: current === notebook ? [current, fact] : [current] };
    if (body?.action === "inspect") return { record: body.id === fact.id ? fact : current, evidence: [], lineage: [] };
    if (body?.action === "forget") { current = { ...notebook, version: 4, text: "Blue paper" }; return {}; }
  });
  const view = mount(createElement(MemorySettings, { botId: "first" }));
  const detail = () => view.container.querySelector<HTMLTextAreaElement>("[data-memory-detail-id] textarea")!;
  const inspect = (id: string) => press(view.container.querySelector<HTMLButtonElement>('[data-memory-id="' + id + '"] button')!);
  await settle(); await settle(); await inspect("chunk");
  await act(async () => type(detail(), "White paper\nGreen ink"));
  if (!typed) await act(async () => type(detail(), notebook.text));
  await inspect("ink");
  await press(view.container.querySelector<HTMLInputElement>("[data-memory-detail-id] input[type=checkbox]")!);
  await press(button(view.container, "Forget memory"));
  await inspect("chunk");
  if (typed) {
    expect(detail().value).toBe("White paper\nGreen ink");
    await press(button(view.container, "Save correction"));
    expect(corrections()).toEqual([{ action: "correct", version: 3, id: "chunk", text: "White paper\nGreen ink" }]);
    expect(detail().readOnly).toBe(true);
    await press(button(view.container, "Reload"));
  }
  expect(detail().value).toBe("Blue paper");
  await act(async () => type(detail(), "Notes"));
  await press(button(view.container, "Save correction"));
  expect(corrections()).toEqual([
    ...(typed ? [{ action: "correct", version: 3, id: "chunk", text: "White paper\nGreen ink" }] : []),
    { action: "correct", version: 4, id: "chunk", text: "Notes" },
  ]);
});

it("R4 unchanged row after closing details", async () => {
  const fact = { ...record, id: "same" };
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") return { records: [fact] };
    if (body?.action === "inspect") return { record: fact, evidence: [], lineage: [] };
  });
  const { container } = mount(createElement(MemorySettings, { botId: "first" }));
  await settle(); await settle();
  const box = () => container.querySelector<HTMLTextAreaElement>("[data-memory-detail-id] textarea")!;
  await press(button(container, "Inspect memory"));
  await act(async () => type(box(), "In progress"));
  await press(button(container, en["memoryReview.closeDetails"]));
  await press(button(container, "Inspect memory"));
  expect(box().value).toBe("In progress");
});

it.each([false, true])("R6 Learning partial removal with typing %s", async typed => {
  const { LearningView, emptyLearningData } = await import("./LearningSettings");
  const editMemory = vi.fn(async () => {});
  const draw = (text: string, version: number) => createElement(LearningView, {
    botName: "Helper", tasks: [], handlers: { editMemory } as never,
    data: { ...emptyLearningData, loading: false, state: { settings: { enabled: true }, readiness: { ready: false } },
      history: { events: [{ id: "activation", kind: "activated", created_at: 1, undone_at: null, record: { ...record, text, version } }], nextCursor: null } } as never,
  });
  const view = mount(draw("Blue paper\nGreen ink", 3));
  await press(view.container.querySelector<HTMLElement>("[data-learning-focus='medit:rec-1']")!);
  const field = () => view.container.querySelector<HTMLInputElement>("[data-learning-row=rec-1] input");
  if (typed) await act(async () => type(field()!, "White paper\nGreen ink"));
  view.rerender(draw("Blue paper", 4));
  if (typed) {
    expect([field()?.value, view.container.querySelector("[data-learning-row]")?.textContent?.includes("Blue paper"), view.container.textContent?.includes(en["learningScreen.error.changed"])]).toEqual(["White paperGreen ink", true, false]);
  }
  expect(field()?.value).toBe(typed ? "White paperGreen ink" : "Blue paper");
  await press(button(view.container, en["learningScreen.save"]));
  expect(editMemory).toHaveBeenCalledWith(expect.objectContaining({ recordVersion: typed ? 3 : 4 }), typed ? "White paperGreen ink" : "Blue paper");
});

it("R6 Learning passive replacement keeps the opening version", async () => {
  const { LearningView, emptyLearningData } = await import("./LearningSettings");
  const editMemory = vi.fn(async () => {});
  const draw = (text: string, version: number) => createElement(LearningView, {
    botName: "Helper", tasks: [], handlers: { editMemory } as never,
    data: { ...emptyLearningData, loading: false, state: { settings: { enabled: true }, readiness: { ready: false } },
      history: { events: [{ id: "activation", kind: "activated", created_at: 1, undone_at: null, record: { ...record, text, version } }], nextCursor: null } } as never,
  });
  const view = mount(draw("Blue paper", 3));
  await press(view.container.querySelector<HTMLElement>("[data-learning-focus='medit:rec-1']")!);
  await act(async () => type(view.container.querySelector<HTMLInputElement>("[data-learning-row] input")!, "White paper"));
  view.rerender(draw("Other words", 4));
  await press(button(view.container, en["learningScreen.save"]));
  expect(editMemory).toHaveBeenCalledWith(expect.objectContaining({ recordVersion: 3 }), "White paper");
});

it.each([false, true])("R6 live Learning save conflict %s", async conflict => {
  let latest = record;
  const reads: boolean[] = [];
  api.mockImplementation(async (path: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}");
    if (body.action === "correct") {
      sent.push(body);
      latest = { ...record, version: 4, text: conflict ? "Other version" : body.text };
      if (conflict && corrections().length === 1) throw stale();
      return { record: latest };
    }
    if (body.action === "learning-history") {
      reads.push(!!document.querySelector("[data-learning-row] input"));
      return { events: [{ id: "activation", kind: "activated", record_id: record.id, record_version: 3, created_at: 1, undone_at: null, record: latest, scopeLabel: "Shared notes", source: null }], nextCursor: null };
    }
    if (path === "/api/memory/status") return { mode: "active" };
    if (path.endsWith("/learning")) return { settings: { enabled: true }, revision: 1, readiness: { ready: false } };
    if (path.endsWith("/lessons")) return { lessons: [], revision: 1 };
    return {};
  });
  const { container } = mount(createElement(LearningSettings, { bot: { id: "bot-1", name: "Helper" } as never }));
  await settle(); await settle();
  await press(container.querySelector<HTMLElement>("[data-learning-focus='medit:rec-1']")!);
  const field = () => container.querySelector<HTMLInputElement | HTMLTextAreaElement>("[data-learning-row] input,[data-learning-row] textarea");
  await act(async () => type(field()!, "My correction"));
  await press(button(container, en["learningScreen.save"]));
  expect([corrections().map(body => [body.version, body.text]), reads, field()?.value, container.textContent?.includes(latest.text), container.textContent?.includes(en["memoryReview.error.conflict"])]).toEqual([[[3, "My correction"]], [false, conflict], conflict ? "My correction" : undefined, true, conflict]);
  if (conflict) {
    expect(container.querySelector("[data-learning-row]")?.textContent).toContain("Other version");
    expect(field()?.readOnly).toBe(true);
    await press(button(container, "Reload"));
    expect(field()?.value).toBe("Other version");
    await checkReloadedText(container, "My correction");
    await act(async () => type(field()!, "My correction"));
    await press(button(container, en["learningScreen.save"]));
    expect(corrections()[1]).toEqual({ action: "correct", id: record.id, version: 4, text: "My correction" });
    expect(field()).toBeNull();
  }
});

it("R6 Settings compares and retries", async () => {
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") return { records: [record] };
    if (body?.action === "inspect") {
      if (body.version === 5) throw new Error("MEMORY_NOT_FOUND");
      return { record: body.version === 4 ? { ...record, version: 4, text: "Other version" } : record, evidence: [], lineage: [] };
    }
  });
  const { container } = mount(createElement(MemorySettings, { botId: "first" }));
  await settle(); await settle(); await press(button(container, "Inspect memory"));
  const box = () => container.querySelector<HTMLTextAreaElement>("[data-memory-detail-id] textarea");
  await act(async () => type(box()!, "My correction"));
  await press(button(container, "Save correction"));
  expect([corrections()[0]?.version, box()?.value, container.querySelector("[data-testid=memory-record-text]")?.textContent, container.textContent?.includes(en["memoryReview.error.conflict"])]).toEqual([3, "My correction", "Other version", true]);
  expect(box()?.readOnly).toBe(true);
  await press(button(container, "Reload"));
  expect(box()?.value).toBe("Other version");
  await act(async () => type(box()!, "My newer correction"));
  await press(button(container, "Save correction"));
  expect(corrections()[1]).toEqual({ action: "correct", id: record.id, version: 4, text: "My newer correction" });
});

it.each(["lesson", "suggestion"])("R6 Learning compares and retries a %s", async kind => {
  const writes: any[] = [];
  api.mockImplementation(async (path: string, init?: { body?: string }) => {
    if (path === "/api/memory/action") return { events: [], nextCursor: null };
    if (init?.body) {
      writes.push(JSON.parse(init.body));
      if (writes.length === 1) throw Object.assign(new Error("Changed"), { status: 409, body: { code: "REVISION_CONFLICT" } });
      return {};
    }
    const current = { id: "one", version: writes.length ? 2 : 1, text: writes.length ? "New words" : "Old words", createdAt: 1 };
    if (path.endsWith("/learning")) return { settings: { enabled: true }, revision: 1, readiness: { ready: false } };
    if (path.endsWith("/lessons")) return { lessons: kind === "lesson" ? [{ ...current, kind: "rule", state: "active", origin: "typed" }] : [], revision: 1 };
    if (path.endsWith("/suggestions")) return { suggestions: kind === "suggestion" ? [{ ...current, kind: "lesson", state: "suggested", origin: "feedback" }] : [] };
    return {};
  });
  const { container } = mount(createElement(LearningSettings, { bot: { id: "bot-1", name: "Helper" } as never }));
  await settle(); await settle();
  const row = () => container.querySelector<HTMLElement>("[data-learning-row=one]")!;
  await press(button(row(), "Edit"));
  await act(async () => type(row().querySelector("input")!, "Mine"));
  await press(button(row(), "Save"));
  const shown = row().textContent?.includes("New words");
  const copy = row().querySelector("textarea");
  expect([copy?.value, copy?.readOnly, row().textContent?.includes(en["memoryReview.error.conflict"])]).toEqual(["Mine", true, true]);
  await press(button(row(), "Reload"));
  expect(row().querySelector("input")?.value).toBe("New words");
  await checkReloadedText(row(), "Mine");
  await act(async () => type(row().querySelector("input")!, "Mine"));
  await press(button(row(), "Save"));
  expect([shown, writes.map(body => [body.expectedRevision, body.text])]).toEqual([true, [[1, "Mine"], [2, "Mine"]]]);
});

it("R6 Settings keeps typed words when a refused edit finds the old version erased", async () => {
  const notebook = { ...record, text: "Paper\nGreen ink", assertion: "unverified-import" };
  const clean = { ...notebook, version: 4, text: "Paper" };
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") return { records: [corrections().length ? clean : notebook] };
    if (body?.action === "inspect") return {
      record: body.version === 4 ? clean : corrections().length ? { ...notebook, state: "deleted", text: "" } : notebook,
      evidence: [], lineage: [],
    };
  });
  const { container } = mount(createElement(MemorySettings, { botId: "first" }));
  await settle(); await settle(); await press(button(container, "Inspect memory"));
  const box = () => container.querySelector<HTMLTextAreaElement>("[data-memory-detail-id] textarea");
  await act(async () => type(box()!, "Notes\nGreen ink"));
  await press(button(container, "Save correction"));
  expect(box()).toBeNull();
  await press(button(container, "Inspect memory"));
  expect([box()?.value, box()?.readOnly]).toEqual(["Notes\nGreen ink", true]);
  await tryDraftSave(container, "Save correction");
  expect(corrections()).toHaveLength(1);
  await press(button(container, "Reload"));
  expect(box()?.value).toBe("Paper");
});

it.each(draftCases)("R7 Settings $path", async ({ original, draft, fact, intermediate, current }) => {
  const notebook = { ...record, text: original, assertion: "unverified-import" };
  const other = { ...record, id: "other", text: fact };
  const survivor = { ...notebook, version: intermediate ? 5 : 4, text: current };
  let saved = notebook;
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") return { records: saved === survivor ? [saved] : [saved, other] };
    if (body?.action === "forget") { saved = survivor; return {}; }
    if (body?.action === "inspect") {
      if (Number(body.version) > saved.version) throw new Error("MEMORY_NOT_FOUND");
      return { record: body.id === other.id ? other : body.version === saved.version ? saved :
        saved === survivor ? { ...notebook, state: "deleted", text: "" } : notebook, evidence: [], lineage: [] };
    }
  }, () => saved === survivor ? new Error("MEMORY_NOT_FOUND") : stale());
  const { container } = mount(createElement(MemorySettings, { botId: "first" }));
  const inspect = (id: string) => press(container.querySelector<HTMLButtonElement>(`[data-memory-id="${id}"] button`)!);
  const box = () => container.querySelector<HTMLTextAreaElement>("[data-memory-detail-id] textarea");
  await settle(); await settle(); await inspect(record.id);
  await act(async () => type(box()!, draft));
  if (intermediate) {
    saved = { ...notebook, version: 4, text: intermediate };
    await press(button(container, "Save correction"));
  }
  await inspect(other.id);
  await press(container.querySelector<HTMLInputElement>("[data-memory-detail-id] input[type=checkbox]")!);
  await press(button(container, "Forget memory"));
  await inspect(record.id);
  await tryDraftSave(container, "Save correction");
  expect([corrections().map(body => [body.version, body.text]), box()?.value, box()?.readOnly]).toEqual([[[3, draft]], draft, true]);
  expect(container.textContent).toContain(en["memoryReview.error.conflict"]);
  await press(button(container, "Reload"));
  expect([box()?.value, box()?.readOnly]).toEqual([current, false]);
  await checkReloadedText(container, draft);
  await act(async () => type(box()!, "New notes"));
  await press(button(container, "Save correction"));
  expect(corrections()[1]).toEqual({ action: "correct", version: survivor.version, text: "New notes", id: record.id });
});

it.each(draftCases)("R7 Learning $path", async ({ original, draft, fact, intermediate, current }) => {
  const other = { ...record, id: "other", text: fact };
  let saved = { ...record, text: original };
  api.mockImplementation(async (path: string, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? "{}");
    if (body.action === "waiting-list") return { items: [], summary: { subjects: [], total: 0, later: 0 } };
    if (body.action === "correct") { sent.push(body); throw saved.text === current ? new Error("MEMORY_NOT_FOUND") : stale(); }
    if (body.action === "learning-history") return { events: [{ id: "activation", kind: "activated", record_id: record.id, record_version: 3, created_at: 1, undone_at: null, record: saved }], nextCursor: null };
    if (path === "/api/memory/status") return status;
    if (path.endsWith("/learning")) return { settings: { enabled: true }, revision: 1, readiness: { ready: false } };
    if (path.endsWith("/lessons")) return { lessons: [], revision: 1 };
    if (body.action === "list") return { records: [other] };
    if (body.action === "inspect") return { record: other, evidence: [], lineage: [] };
    if (body.action === "forget") saved = { ...saved, version: saved.version + 1, text: current };
    return {};
  });
  const { container } = mount(createElement(LearningSettings, { bot: { id: "bot-1", name: "Helper" } as never }));
  const writer = mount(createElement(MemorySettings, { botId: "first" })).container;
  await settle(); await settle();
  const row = () => container.querySelector<HTMLElement>("[data-learning-row=rec-1]")!;
  const field = () => row().querySelector<HTMLInputElement | HTMLTextAreaElement>("input,textarea");
  await press(row().querySelector<HTMLElement>("[data-learning-focus='medit:rec-1']")!);
  await act(async () => type(field()!, draft));
  const typed = field()!.value;
  if (intermediate) {
    saved = { ...saved, version: 4, text: intermediate };
    await press(button(row(), "Save"));
  }
  await press(button(writer, "Inspect memory"));
  await press(writer.querySelector<HTMLInputElement>("[data-memory-detail-id] input[type=checkbox]")!);
  await press(button(writer, "Forget memory"));
  await tryDraftSave(row());
  expect([corrections().map(body => [body.version, body.text]), field()?.value, field()?.readOnly]).toEqual([[[3, typed]], typed, true]);
  expect(row().textContent).toContain(en["memoryReview.error.conflict"]);
  await press(button(row(), "Reload"));
  expect([field()?.value, field()?.readOnly]).toEqual([current, false]);
  await checkReloadedText(row(), typed);
  await act(async () => type(field()!, "New notes"));
  await press(button(row(), "Save"));
  expect(corrections()[1]).toMatchObject({ version: saved.version, text: "New notes" });
});

const fact = rememberedItemFromFrame({ botId: "bot-1", threadId: "thread-1", eventId: "stored", replyMessageId: "reply", text: "Friday", template: 1, recordId: "note", recordVersion: 3 })!.item;
function Reply({ thread = "thread-1", hold = vi.fn() }: { thread?: string; hold?: () => void }) {
  const value = useThreadChips("bot-1", thread, false, { before: hold });
  return createElement(ChipsProvider, { value, children: createElement(MessageChip, { messageId: "reply", botName: "Wren" }) });
}
async function opened() {
  const { container } = mount(createElement(Reply));
  await settle();
  await press(container.querySelector<HTMLElement>("[aria-expanded]")!);
  return container;
}
const tapAction = (root: HTMLElement, label: RegExp) => press([...root.querySelectorAll("button")].find(b => label.test(b.textContent!))!);

it("reads back a lost Undo, puts back only the shown version, and recounts", async () => {
  let archived = false;
  boundary((path, body) => {
    if (path.includes("/lessons")) return { chips: archived ? [] : [fact] };
    if (body?.action === "inspect") return { record: { id: "note", version: 3, text: "Friday", state: archived ? "archived" : "active" } };
    archived = body?.action === "learning-undo";
    throw Error("lost");
  });
  const root = await opened();
  await tapAction(root, /^(Undo|Forget)$/);
  expect(root.textContent).toContain("Undone. Wren no longer uses these words.");
  expect(root.textContent).toContain("Nothing kept from this reply");
  expect(root.textContent).not.toContain("Friday");
  await press(button(root, "Put back"));
  expect(sent).toContainEqual({ action: "restore-archive", id: "note", version: 3 });
  expect(root.textContent).toContain("Friday");
  expect(root.textContent).toContain("Remembered 1 thing");
});
it("Check again reads an unknown Undo without repeating it", async () => {
  let offline = false;
  boundary((path, body) => {
    if (body?.action === "learning-undo") offline = true;
    if (offline) throw Error("offline");
    if (path.includes("/lessons")) return { chips: [fact] };
    return { record: { id: "note", version: 3, state: "active", text: "Friday" } };
  });
  const root = await opened();
  await tapAction(root, /^(Undo|Forget)$/);
  expect(root.querySelector("[role=alert]")?.textContent ?? "").toContain("This may or may not be undone.");
  offline = false;
  await press(button(root, "Check again"));
  expect(sent.filter(b => b.action === "learning-undo")).toHaveLength(1);
  expect(root.textContent).toContain("Nothing was undone.");
  expect(root.textContent).not.toContain("Put back");
});
it("Change reads back a committed correction even when the answer went missing", async () => {
  boundary(() => ({ chips: corrections().length ? [{ ...fact, recordVersion: 4, edited: true, text: "Thursday" }] : [fact] }));
  const root = await opened();
  await tapAction(root, /^(Change|Edit)$/);
  act(() => type(root.querySelector("input")!, "Thursday"));
  await press(button(root, "Save"));
  expect(root.textContent).toContain("Thursday");
  expect(root.querySelector("input")).toBeNull();
  expect(corrections()).toEqual([{ action: "correct", id: "note", version: 3, text: "Thursday" }]);
});
it("Change retains a rejected draft until cancelled, then focuses the same row", async () => {
  boundary(() => ({ chips: [fact] }));
  const root = await opened();
  await tapAction(root, /^(Change|Edit)$/);
  act(() => type(root.querySelector("input")!, "Thursday"));
  await press(button(root, "Save"));
  expect(root.querySelector("[role=alert]")?.textContent ?? "").toContain("Not saved. Your words are still here and Wren still uses the old ones.");
  expect(root.querySelector("input")?.value).toBe("Thursday");
  await press(button(root, "Cancel"));
  expect(document.activeElement).toBe(button(root, "Change"));
});
it("opens Memory on the bot that owns the line", async () => {
  boundary(() => ({ chips: [fact] }));
  const root = await opened();
  const open = vi.fn();
  window.addEventListener("murage:open-memory", open, { once: true });
  const link = [...root.querySelectorAll("button")].find(b => b.textContent === "Open Memory");
  if (link) await press(link);
  expect(open.mock.calls[0]?.[0].detail).toEqual({ botId: "bot-1" });
  window.removeEventListener("murage:open-memory", open);
});
it("holds settle reads and fences old answers including a return to the same chat", async () => {
  const hold = vi.fn();
  let deliver!: (value: unknown) => void;
  api.mockImplementationOnce(() => new Promise(resolve => { deliver = resolve; })).mockResolvedValue({ chips: [] });
  const view = mount(createElement(Reply, { hold }));
  view.rerender(createElement(Reply, { thread: "other", hold }));
  view.rerender(createElement(Reply, { hold }));
  await settle();
  await act(async () => deliver({ chips: [fact] }));
  expect([view.container.textContent, hold.mock.calls.length]).toEqual(["", 1]);
});
function Room() {
  const value = useRoomChips(["bot-1", "other"], "room", false);
  return createElement(ChipsProvider, { value, children: createElement(MessageChip, { messageId: "reply", botName: "Wren" }) });
}

it("reserves no answer slot under an empty room reply", async () => {
  boundary(() => ({ chips: [] }));
  const { container } = mount(createElement(Room));
  await settle();
  expect(container.querySelector(".reply-end")).toBeNull();
});

it("room refocus keeps an open correction through a failed member read until confirmed removal", async () => {
  let phase = "present";
  boundary(path => {
    if (path.includes("/other/")) {
      if (phase === "removed") throw Error("offline");
      return { chips: [] };
    }
    if (phase === "unknown") throw Error("offline");
    return { chips: phase === "removed" ? [] : [fact] };
  });
  const { container } = mount(createElement(Room));
  await settle();
  await press(container.querySelector<HTMLElement>("[aria-expanded]")!);
  await press(button(container, "Change"));
  act(() => type(container.querySelector("input")!, "Thursday"));
  phase = "unknown";
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(container.querySelector("input")?.value).toBe("Thursday");
  phase = "removed";
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(container.querySelector("input")).toBeNull();
  expect(container.textContent).not.toContain("Friday");
});

it("room chip matches the reply speaker even with two members of the same name", async () => {
  boundary(path => ({ chips: [{ ...fact, eventId: path, text: path.includes("/other/") ? "Foreign" : "Friday" }] }));
  const { container } = mount(createElement(Room));
  await settle();
  const line = container.querySelector<HTMLElement>("[aria-expanded]");
  if (line) await press(line);
  expect(container.textContent).not.toContain("Foreign");
  expect(container.textContent).toContain("Friday");
});

it("Forget in Memory clears the opened row and its draft even offline", async () => {
  boundary(() => ({ chips: [fact] }));
  const root = await opened();
  await tapAction(root, /^(Change|Edit)$/);
  api.mockRejectedValue(Error("offline"));
  await act(async () => { window.dispatchEvent(new CustomEvent("murage:memory-forgotten", { detail: { id: "note" } })); });
  expect([root.querySelector("input")?.value, root.textContent?.includes("Friday")]).toEqual([undefined, false]);
});

it("a failed Put back reports only the archive the server still sees", async () => {
  let archived = false;
  boundary((path, body) => {
    if (path.includes("/lessons")) return { chips: archived ? [] : [fact] };
    if (body?.action === "inspect") return { record: { id: "note", version: 3, state: "archived", text: "Friday" } };
    archived = true;
    throw Error("offline");
  });
  const root = await opened();
  await tapAction(root, /^(Undo|Forget)$/);
  const back = [...root.querySelectorAll("button")].find(b => b.textContent === "Put back");
  if (back) await press(back);
  expect(root.querySelector("[role=alert]")?.textContent ?? "").toContain("Couldn't put it back. It is still put away.");
});

it("a stale Undo shows the new version and links to Memory", async () => {
  let stale = false;
  boundary((path) => {
    if (path.includes("/lessons")) return { chips: [stale ? { ...fact, recordVersion: 4, text: "Thursday" } : fact] };
    stale = true;
    throw Object.assign(Error("changed"), { status: 409 });
  });
  const root = await opened();
  await tapAction(root, /^(Undo|Forget)$/);
  expect(root.querySelector("[role=alert]")?.textContent ?? "").toContain("This memory changed since it was learned. Nothing was undone.");
  expect(root.textContent).toContain("Thursday");
  expect(root.textContent).not.toContain("Friday");
  expect(button(root, "Open it in Memory")).toBeTruthy();
});

it("the newest reply reserves an inline row and holds the answers outside the measured dock", async () => {
  const { SuggestedNext } = await import("./SuggestedNext");
  boundary(() => ({ chips: [] }));
  const pick = vi.fn();
  function Chat() {
    const value = useThreadChips("bot-1", "thread-1", false);
    return createElement(ChipsProvider, { value, children: createElement("section", null,
      createElement("div", { "data-testid": "chat-scroll" }, createElement(MessageChip, { messageId: "reply", botName: "Wren" })),
      createElement("div", { "data-composer": "" }, createElement(SuggestedNext, { steps: ["One", "Two", "Three"], onPick: pick }))) });
  }
  const { container } = mount(createElement(Chat));
  await settle();
  const scroll = container.querySelector<HTMLElement>("[data-testid=chat-scroll]")!;
  expect(scroll.querySelector("[data-suggested-next]")?.textContent).toBe("OneTwoThree");
  expect(container.querySelector("[data-composer]")?.childElementCount).toBe(0);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 410)); });
  Object.defineProperty(scroll, "scrollHeight", { value: 500 });
  act(() => { scroll.dispatchEvent(new Event("scroll")); });
  expect(scroll.querySelectorAll("button:enabled")).toHaveLength(0);
  act(() => { scroll.scrollTop = 500; scroll.dispatchEvent(new Event("scroll")); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 410)); });
  await press(button(scroll, "Three"));
  expect(pick).toHaveBeenCalledWith("Three");
});

it("a late live frame never reintroduces words after a newer read", async () => {
  boundary(() => ({ chips: [] }));
  const { container } = mount(createElement(Reply));
  await settle();
  await act(async () => { window.dispatchEvent(new CustomEvent("murage:learning-remembered", { detail: { ...fact, botId: "bot-1", threadId: "thread-1" } })); });
  expect(container.querySelector("[data-testid=learned-chip]")).toBeNull();
});

const lesson = { ...fact, kind: "lesson", group: "lesson", lessonId: "style-note", lessonVersion: 1,
  actions: { ...fact.actions, undo: true, forget: false, restorable: true } } as const;

it.each([fact, lesson])("unchanged $kind Save closes without a write and keeps the original Undo", async item => {
  boundary((_path, body) => {
    if (body?.action === "inspect") return { record: { id: "note", version: 3, text: "Friday", state: "archived" } };
    return { chips: sent.some(b => b.action === "learning-undo") ? [] : [item] };
  });
  const root = await opened();
  for (const words of ["Friday", "  Friday  "]) {
    await press(button(root, "Change"));
    act(() => type(root.querySelector("input")!, words));
    await press(button(root, "Save"));
    expect(api.mock.calls.filter(([, init]) => init?.method)).toEqual([]);
    expect(root.querySelector("input")).toBeNull();
  }
  await press(button(root, "Undo"));
  if (item.kind === "lesson") {
    expect(api.mock.calls.find(([, init]) => init?.method === "DELETE")?.[1].body).toBe(JSON.stringify({ expectedRevision: 1 }));
  } else {
    expect(sent[0]).toEqual({ action: "learning-undo", eventId: "stored" });
    expect(root.textContent).toContain("Undone. Wren no longer uses these words.");
  }
});

it.each([fact, lesson])("competing $kind Save keeps both versions until the owner saves the draft", async item => {
  const writes: any[] = [];
  let stored = item;
  api.mockImplementation(async (_path, init) => {
    if (!init?.body) return { chips: [stored] };
    const body = JSON.parse(init.body);
    writes.push(body);
    if (writes.length === 1) {
      stored = { ...item, text: "Monday", recordVersion: 4, lessonVersion: 2, edited: true };
      throw stale();
    }
    stored = { ...stored, text: body.text, recordVersion: 5, lessonVersion: 3 };
  });
  const root = await opened();
  await press(button(root, "Change"));
  act(() => type(root.querySelector("input")!, "Thursday"));
  await press(button(root, "Save"));
  expect(root.querySelector("input")?.value).toBe("Thursday");
  expect(root.querySelector("[role=alert]")?.textContent).toContain("Monday");
  expect(writes).toHaveLength(1);
  await press(button(root, "Save"));
  expect(writes.map(w => [w.version ?? w.expectedRevision, w.text])).toEqual(item.kind === "lesson"
    ? [[1, "Thursday"], [2, "Thursday"]] : [[3, "Thursday"], [4, "Thursday"]]);
  expect(root.querySelector("input")).toBeNull();
  expect(root.textContent).toContain("Thursday");
});

it("focus shows newer words beside the draft and Cancel accepts them without writing", async () => {
  let stored = fact;
  boundary(() => ({ chips: [stored] }));
  const root = await opened();
  await press(button(root, "Change"));
  act(() => type(root.querySelector("input")!, "Thursday"));
  stored = { ...fact, recordVersion: 4, edited: true, text: "Monday" };
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(root.querySelector("[role=alert]")?.textContent).toContain("Monday");
  expect(root.querySelector("input")?.value).toBe("Thursday");
  await press(button(root, "Cancel"));
  expect([root.querySelector("input"), root.textContent?.includes("Monday"), sent]).toEqual([null, true, []]);
});

it("a changed memory offers Archive memory and puts back the archived version", async () => {
  const edited = { ...fact, text: "Thursday", recordVersion: 4, edited: true };
  let archived = false;
  boundary((path, body) => {
    if (path.includes("/lessons")) return { chips: archived ? [] : [edited] };
    if (body?.action === "inspect") return { record: { id: "note", version: 4, text: "Thursday", state: "archived" } };
    archived = body?.action === "archive";
  });
  const root = await opened();
  expect(root.querySelector(".reply-actions")?.textContent).toBe("ChangeArchive memory");
  await press(button(root, "Archive memory"));
  expect(sent[0]).toEqual({ action: "archive", id: "note", version: 4 });
  expect(root.textContent).toContain("Memory archived.");
  expect(root.textContent).not.toContain("Undone");
  await press(button(root, "Put back"));
  expect(sent.at(-1)).toEqual({ action: "restore-archive", id: "note", version: 4 });
  expect(root.textContent).toContain("Thursday");
});

it("a changed lesson offers removal instead of undoing the edit", async () => {
  boundary(() => ({ chips: [{ ...lesson, lessonVersion: 2 }] }));
  const root = await opened();
  expect(root.querySelector(".reply-actions")?.textContent).toBe("ChangeRemove");
  expect(root.textContent).not.toContain("Undo");
});

it.each(["skill", "routine"])("room $0 uses improvement words in the line, announcement and card", async procedureKind => {
  const item = rememberedItemFromFrame({ ...fact, botId: "bot-1", threadId: "room", kind: "learning.improved", procedureKind, text: "Weekly brief" })!.item;
  boundary(() => ({ chips: [item] }));
  function Room() {
    const value = useRoomChips(["bot-1"], "room", false);
    return createElement(ChipsProvider, { value, children: createElement(MessageChip, { messageId: "reply", botName: "Wren" }) });
  }
  const { container } = mount(createElement(Room));
  await settle();
  expect(container.querySelector(".reply-label")?.textContent).toBe("Wren improved how it does Weekly brief");
  expect(container.querySelector("[role=status]")?.textContent).toContain("Wren");
  expect(container.textContent).not.toMatch(/remembered/i);
  await press(container.querySelector<HTMLElement>("[aria-expanded]")!);
  expect(container.textContent).not.toMatch(/remembered/i);
  expect(container.textContent).toContain("Weekly brief");
});

it("empty replies reserve only the newest slot without mounting any editors", async () => {
  boundary(() => ({ chips: [] }));
  function Chat() {
    const value = useThreadChips("bot-1", "thread-1", false);
    return createElement(ChipsProvider, { value, children: ["older", "reply"].map(messageId =>
      createElement(MessageChip, { key: messageId, messageId, botName: "Wren" })) });
  }
  const ids = vi.spyOn(React, "useId");
  try {
    const { container } = mount(createElement(Chat));
    await settle();
    expect([...container.querySelectorAll(".reply-end")].map(el => el.getAttribute("data-reply"))).toEqual(["reply"]);
    expect(ids).not.toHaveBeenCalled();
  } finally { ids.mockRestore(); }
});

it.each([10, 1000])("groups %i replies without recopying the growing map", async size => {
  const chips = Array.from({ length: size }, (_, i) => ({ ...fact, eventId: String(i), replyMessageId: i ? String(i) : "reply" }));
  boundary(() => ({ chips }));
  const iterate = Map.prototype[Symbol.iterator];
  let entries = 0;
  const spy = vi.spyOn(Map.prototype, Symbol.iterator).mockImplementation(function (this: Map<unknown, unknown>) {
    if (this.has("reply")) entries += this.size;
    return iterate.call(this);
  });
  try {
    const { container } = mount(createElement(Reply));
    await settle();
    expect(container.textContent).toContain("Friday");
    expect(entries).toBeLessThanOrEqual(3 * size);
  } finally { spy.mockRestore(); }
});

it("groups many events on one reply without repeatedly scanning earlier events", async () => {
  let reads = 0;
  const chips = Array.from({ length: 1000 }, (_, i) => ({ ...fact, get eventId() { reads++; return String(i); } }));
  boundary(() => ({ chips }));
  const { container } = mount(createElement(Reply));
  await settle();
  expect(container.textContent).toContain("Remembered 1000 things");
  expect(reads).toBeLessThan(20 * chips.length);
});

it("3A13 Settings opens the managed memory’s own bot editor", async () => {
  const managed = { ...record, kind: "commitment" };
  boundary((path, body) => {
    if (path === "/api/memory/status") return { ...status, scopes: [{ id: "scope-1", kind: "bot", ownerKey: "moss", label: "Moss" }] };
    if (body?.action === "list") return { records: [managed], scopeIds: ["scope-1"] };
    if (body?.action === "inspect") return { record: managed, evidence: [], lineage: [] };
    return null;
  });
  const { container } = mount(createElement(MemorySettings, {}));
  await settle(); await settle(); await settle();
  await press(button(container, en["memorySettings.openMemory"]));
  await press(button(container, en["memorySettings.inspect"]));
  const detail = container.querySelector<HTMLElement>("[data-memory-detail-id]")!;
  const link = [...detail.querySelectorAll("button")].find(el => el.textContent === en["memoryPanel.settings"]);
  expect(link).toBeDefined();
  await press(link!);
  expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleSettings", open: true, botId: "moss", intent: expect.objectContaining({ section: "memory" }) }));
});

it("FS9 Settings record Forget also opens the selection", async () => {
  boundary((path, body) => {
    if (path === "/api/memory/status") return status;
    if (body?.action === "list") return { records: [record] };
    if (body?.action === "inspect") return { record, evidence: [], lineage: [] };
    if (body?.action === "forget") return { similar: [{ id: "one", text: "Short replies please.", kind: "memory", place: "Your memory" }] };
    return null;
  });
  const { container } = mount(createElement(MemorySettings, { botId: "first" }));
  await settle(); await settle();
  await press(button(container, "Inspect memory"));
  await press(container.querySelector<HTMLInputElement>("[data-memory-detail-id] input[type=checkbox]")!);
  await press(button(container, "Forget memory"));
  const offered = container.textContent;
  await press(button(container, "Keep them"));
  expect(offered).toContain("Forget these 0 too");
  expect(container.textContent).not.toContain("Short replies please.");
});
