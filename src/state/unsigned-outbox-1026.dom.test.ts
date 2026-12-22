// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { draftJournal } from "../lib/drafts";
import { action, markers, oldBox, oldIndex, unsigned } from "../testing/unsigned-drafts";
import { createOutbox, createSendDelivery, MAX_OUTBOX_ENTRIES } from "./send-delivery";

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const box = () => createOutbox(localStorage, draftJournal);
const seed = (...rows: unknown[]) => localStorage.setItem(oldBox, JSON.stringify(rows));
const raw = () => JSON.parse(localStorage.getItem(oldBox) ?? "null");
const mixed = () => [...markers.map(marker => unsigned(marker)), null, { broken: true }, { ...action("bad"), draft: null }];

it.each(markers)("O1 %s is unavailable even before conversion to an ordinary action", marker => {
  const row = unsigned(marker);
  seed(row);
  const outbox = box();
  expect([outbox.list(), outbox.has(row.sendId), raw()]).toEqual([[], false, [row]]);
});

it.each(["remove", "bump", "holdForIndex", "settle"] as const)("O2 %s cannot mutate dormant rows by send id", operation => {
  const rows = mixed();
  seed(...rows);
  const outbox = box();
  for (const id of markers) {
    if (operation === "remove") outbox.remove(id);
    else if (operation === "settle") outbox.settle(action(id), "acked");
    else outbox[operation](action(id));
  }
  expect([raw(), localStorage.getItem(oldIndex)]).toEqual([rows, null]);
});

it.each([MAX_OUTBOX_ENTRIES, 1000])("O3 %i dormant sends consume no active capacity", n => {
  const rows = Array.from({ length: n }, (_, i) => unsigned(markers[i % markers.length], String(i)));
  seed(...rows);
  const result = box().add(action());
  expect([result, box().list().map(e => e.sendId), raw().length]).toEqual(["ok", ["fresh"], n]);
});

it.each(["message", "queue", "retry", "refusal"])("O4 %s reconciliation never posts, recovers or settles anonymous work", async path => {
  const rows = mixed();
  seed(...rows);
  const effect = vi.fn();
  const delivery = createSendDelivery({
    outbox: box(), now: Date.now, setTimer: setTimeout, showSending: effect, settleSending: effect,
    post: async entry => { effect(entry); return {}; }, receipt: effect, recover: effect,
  });
  if (path === "refusal") for (const id of markers) delivery.resolveRefused(id);
  else delivery.reconcile({
    messageSendIds: new Set(path === "message" ? markers : []),
    pendingSendIds: new Set(path === "queue" ? markers : []),
  });
  await vi.advanceTimersByTimeAsync(5000);
  expect([effect.mock.calls, raw()]).toEqual([[], rows]);
});

it.each([...markers, "unrelated"])("O5 new action %s and its index survive an old tab rewriting the original array", sendId => {
  const rows = mixed(), entry = action(sendId);
  seed(...rows);
  localStorage.setItem(oldIndex, '["previous"]');
  const outbox = box();
  const result = outbox.add(entry);
  outbox.holdForIndex(entry);
  const indexes = Object.keys(localStorage).filter(key => key !== oldIndex && key.endsWith(":indexing"));
  const original = [raw(), localStorage.getItem(oldIndex), indexes.map(key => JSON.parse(localStorage.getItem(key)!))];
  seed(...rows, action("older"));
  localStorage.setItem(oldIndex, "[]");
  const restored = box().list().filter(row => row.sendId === sendId);
  box().settle(entry, "acked");
  expect({ original, result, restored, left: raw() }).toEqual({
    original: [rows, '["previous"]', [[sendId]]], result: "ok", restored: [{ ...entry, indexing: true }], left: [...rows, action("older")],
  });
});

it("O6 settling an eligible old action preserves even colliding and newly arrived unknown rows", () => {
  const entry = action("same"), rows = [...mixed(), unsigned("draft", "same")];
  seed(entry, ...rows);
  const outbox = box();
  const eligible = outbox.list().filter(row => row.text === entry.text);
  const newer = unsigned("legacyDraft", "late");
  seed(entry, ...rows, newer);
  outbox.settle(entry, "acked");
  expect([eligible, raw(), box().list()]).toEqual([[entry], [...rows, newer], []]);
});

it.each(["read", "quota", "corrupt"])("O7 %s failure leaves the old key untouched", failure => {
  const entry = action("old");
  seed(entry, ...mixed());
  if (failure === "corrupt") localStorage.setItem(oldBox, "[");
  const original = localStorage.getItem(oldBox);
  const { getItem, setItem, removeItem } = Storage.prototype;
  const mutations: string[] = [];
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(key => {
    if (failure === "read" && key === oldBox) throw new DOMException("unavailable");
    return getItem.call(localStorage, key);
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => {
    if (failure === "quota" && key === oldBox) throw new DOMException("full", "QuotaExceededError");
    if (key === oldBox) mutations.push(key);
    setItem.call(localStorage, key, value);
  });
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(key => {
    if (key === oldBox) mutations.push(key);
    removeItem.call(localStorage, key);
  });
  const outbox = box();
  outbox.settle(entry, "acked");
  outbox.add(action());
  vi.restoreAllMocks();
  expect([mutations, localStorage.getItem(oldBox), box().has("fresh")]).toEqual([[], original, true]);
});
