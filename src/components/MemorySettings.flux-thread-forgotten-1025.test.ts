// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// Capture 409 memory_thread_forgotten (MAIN-RULING board :12925; owner q1025-fluxread): Settings renders the owner line the server returns as
// threadForgottenText (server witness: server/flux-memory-capture-409-1025.boot.test.ts). Rendered through the real MemorySettings component.
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const LINE = "Flux code memory_thread_forgotten: Flux has forgotten 1 conversation, so new turns of it are not saved there. Murage's own memory keeps working.";
vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string) => path.startsWith("/api/memory/flux-memory")
    ? { external: true, keyPresent: true, keyOff: null, limitedBots: 0, forgetsWaiting: 0, spaceGone: 0, threadForgottenText: LINE }
    : path.startsWith("/api/memory/status")
      ? { mode: "active", model: { state: "ready" }, semantic: { state: "ready", done: 0, total: 0 }, records: { candidate: 0, active: 0, archived: 0, superseded: 0, deleted: 0 }, held: false, capture: "on", recall: "on", storedMode: "active", backlog: { pending: 0, deferred: 0, failed: 0, leased: 0, more: false }, deletion: { pending: 0, more: false }, scopes: [], excluded: [], audiences: [], bots: [], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] } }
      : null),
  useStore: () => ({ state: { bots: [], groups: [], appSettingsAnchor: null, config: {} }, dispatch: vi.fn() }),
}));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
import { MemorySettings } from "./MemorySettings";

it("W21: the Settings card shows the forgotten-conversation line from the server", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    const line = container.querySelector('[data-testid="flux-memory-thread-forgotten"]');
    expect(line?.textContent).toBe(LINE);
  } finally { await act(async () => root.unmount()); container.remove(); }
});
