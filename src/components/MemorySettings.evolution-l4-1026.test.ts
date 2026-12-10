// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// q1026-l4delrecall (Sean YES :18129, ASTRA :18177): the Settings page (real MemorySettings, workspace page, memory.procedures
// block) shows one tested-improvement control, the classification check, and no recall-evolution control, even when an older
// server still sends status.evolution.
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const evolution = (id: string) => ({ authorized: false, corpus: { id, version: "1", kind: "synthetic" }, policy: { revision: "baseline" }, job: null });
vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string) => path.startsWith("/api/memory/status")
    ? { mode: "active", model: { state: "ready" }, semantic: { state: "ready", done: 0, total: 0 }, records: { candidate: 0, active: 0, archived: 0, superseded: 0, deleted: 0 }, held: false, capture: "on", recall: "on", storedMode: "active", backlog: { pending: 0, deferred: 0, failed: 0, leased: 0, more: false }, deletion: { pending: 0, more: false }, scopes: [], excluded: [], audiences: [], bots: [], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] },
      evolution: evolution("memory-recall-cases"), classificationEvolution: evolution("memory-classification-groups"), procedureEvolution: null }
    : null),
  useStore: () => ({ state: { bots: [], groups: [], appSettingsAnchor: null, config: {} }, dispatch: vi.fn() }),
}));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
import { MemorySettings } from "./MemorySettings";

it("W-L4-UI the Settings page mounts the sorting check only, never the recall-evolution control", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    const labels = [...container.querySelectorAll("section[aria-label]")].map(section => section.getAttribute("aria-label"));
    expect(labels).toContain("Procedure evaluation permissions");
    expect(labels.filter(label => label?.startsWith("Tested"))).toEqual(["Tested improvements to sorting memory statements into categories"]);
  } finally { await act(async () => root.unmount()); container.remove(); }
});
