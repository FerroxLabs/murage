// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// H48 store-off slice (q1026-memtiers r6, DECIDED :25670 "Keep expired notes as Past"; memory store OFF in 1.0.26, so the old layer
// answers): a current memory past its `until` (valid_to, server/memory/routes.ts untilAt) is no longer recalled by any bot
// (server/memory/readable.ts:145), so Settings > Memory must not call it Current. It stays listed, labelled Past; a live timed one and a
// kept one stay Current, and so does a checkpoint (readable.ts:145 never ends one by its valid_to). Rendered through the real MemorySettings list and its
// Inspect button (W-PAST-INSPECT, r7: the detail line in MemoryReview); only the server answers (POST /api/memory/action list, inspect) are fixtures.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const DAY = 86_400_000;
const row = (id: string, validTo: number | null) => ({ id, version: 1, scopeId: "workspace", kind: "fact", text: `${id} text`, assertion: "owner-statement", state: "active", ownerPinned: false, validFrom: Date.now() - 3 * DAY, validTo });
const records = () => [row("memory-ended", Date.now() - DAY), row("memory-timed", Date.now() + DAY), row("memory-kept", null), { ...row("memory-checkpoint", Date.now() - DAY), kind: "checkpoint" }];
const statusBody = () => ({ mode: "active", model: { state: "ready" }, semantic: { state: "ready", done: 0, total: 0 }, records: { candidate: 0, active: 3, archived: 0, superseded: 0, deleted: 0 }, held: false, capture: "on", recall: "on", storedMode: "active", backlog: { pending: 0, deferred: 0, failed: 0, leased: 0, more: false }, deletion: { pending: 0, more: false }, scopes: [], excluded: [], audiences: [], bots: [], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] } });
vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (path.startsWith("/api/memory/action") && init?.method === "POST") {
      const action = String((JSON.parse(init.body ?? "{}") as { action?: string }).action);
      if (action === "inspect") { const id = (JSON.parse(init.body ?? "{}") as { id?: string }).id; const record = records().find(item => item.id === id); return record ? { record, evidence: [], lineage: [] } : null; }
      return action === "list" ? { records: records(), scopeIds: null } : null;
    }
    return path.startsWith("/api/memory/status") ? statusBody() : null;
  }),
  useStore: () => ({ state: { bots: [], groups: [], appSettingsAnchor: null, config: {} }, dispatch: vi.fn() }),
}));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
const { MemorySettings } = await import("./MemorySettings");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pack = (locale: string) => JSON.parse(readFileSync(join(process.cwd(), "src", "locales", `${locale}.json`), "utf8")) as Record<string, string>;
afterEach(async () => { await setLocale("en"); });

it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("H48 W-PAST (%s): a memory past its until is listed as Past, never Current; live timed and kept ones stay Current", async (locale) => {
  await setLocale(locale);
  const own = pack(locale), current = own["memoryReview.stateCurrent"] ?? "\u0000", past = own["memoryReview.statePast"] ?? "\u0000";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    const label = (id: string) => container.querySelector(`li[data-memory-id="${id}"] span`)?.textContent ?? "";
    const shown = { ended: label("memory-ended"), timed: label("memory-timed"), kept: label("memory-kept"), checkpoint: label("memory-checkpoint") };
    expect({ listed: Object.values(shown).every(text => text !== ""), endedPast: shown.ended.includes(past), endedCurrent: shown.ended.includes(current),
      timedCurrent: shown.timed.includes(current), timedPast: shown.timed.includes(past), keptCurrent: shown.kept.includes(current), keptPast: shown.kept.includes(past), checkpointPast: shown.checkpoint.includes(past) },
    `W-PAST (${locale}) ${JSON.stringify(shown)}`).toEqual({ listed: true, endedPast: true, endedCurrent: false, timedCurrent: true, timedPast: false, keptCurrent: true, keptPast: false, checkpointPast: false });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("H48 W-PAST-INSPECT (%s): Inspect on a memory past its until says Past, never Current; Inspect on a live timed one says Current", async (locale) => {
  await setLocale(locale);
  const own = pack(locale), current = own["memoryReview.stateCurrent"] ?? "\u0000", past = own["memoryReview.statePast"] ?? "\u0000";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    const detail = async (id: string) => {
      const button = container.querySelector(`li[data-memory-id="${id}"] button`) as HTMLButtonElement | null;
      await act(async () => { button?.click(); await new Promise(resolve => setTimeout(resolve, 50)); });
      return container.querySelector(`section[data-memory-detail-id="${id}"] p`)?.textContent ?? "";
    };
    const shown = { ended: await detail("memory-ended"), timed: await detail("memory-timed") };
    expect({ opened: shown.ended !== "" && shown.timed !== "", endedPast: shown.ended.includes(past), endedCurrent: shown.ended.includes(current), timedCurrent: shown.timed.includes(current), timedPast: shown.timed.includes(past) },
      `W-PAST-INSPECT (${locale}) ${JSON.stringify(shown)}`).toEqual({ opened: true, endedPast: true, endedCurrent: false, timedCurrent: true, timedPast: false });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
