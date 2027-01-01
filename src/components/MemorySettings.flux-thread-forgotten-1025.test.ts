// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// Capture 409 memory_thread_forgotten (MAIN-RULING board :12925; owner q1025-fluxread): Settings renders the owner line the server returns as
// threadForgottenText (server witness: server/flux-memory-capture-409-1025.boot.test.ts). Rendered through the real MemorySettings component.
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

let account = "on", existing = false, keyPresent = true, open: { forgetsWaiting: number; unconfirmed?: number } = { forgetsWaiting: 0 };
const LINE = "Flux code memory_thread_forgotten: Flux has forgotten 1 conversation, so new turns of it are not saved there. Murage's own memory keeps working.";
vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string) => path.startsWith("/api/memory/flux-memory")
    ? { account, existing, ownerTurn: { capture: "on", inject: "on" }, accountRef: account === "off" ? "a".repeat(16) : undefined, external: true, keyPresent, keyOff: null, limitedBots: 0, ...open, spaceGone: 0, threadForgottenText: LINE }
    : path.startsWith("/api/memory/status")
      ? { mode: "active", model: { state: "ready" }, semantic: { state: "ready", done: 0, total: 0 }, records: { candidate: 0, active: 0, archived: 0, superseded: 0, deleted: 0 }, held: false, capture: "on", recall: "on", storedMode: "active", backlog: { pending: 0, deferred: 0, failed: 0, leased: 0, more: false }, deletion: { pending: 0, more: false }, scopes: [], excluded: [], audiences: [], bots: [], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] } }
      : null),
  useStore: () => ({ state: { bots: [], groups: [], appSettingsAnchor: null, config: {} }, dispatch: vi.fn() }),
}));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
import { MemorySettings } from "./MemorySettings";
import { forgetSentence, forgetLeft } from "@/lib/memory-notes";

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
    const notice = container.querySelector("#memory-use-flux")?.textContent;
    expect(notice).toContain("Before the bot answers");
    expect(notice).toContain("1,024 bytes");
    expect(notice).toContain("even if the turn fails");
    expect(notice).toContain("other engines");
    expect(notice).toContain("sends your message to Flux, never the bot's reply");
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it("shows the account step and checks again on return", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    account = "off";
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    const step = "One more step: turn on memory in your Flux account";
    const link = Array.from(container.querySelectorAll("a")).find(a => a.textContent === "Open Flux Router");
    const before = { step: container.textContent?.includes(step), site: link?.href };
    account = "unknown";
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    const retry = container.textContent?.includes("Couldn't check. Try again.");
    account = "bad_key";
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    const refused = container.textContent?.includes("Flux Router refused your key.");
    account = "on";
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect({ before, retry, refused, done: !container.textContent?.includes(step) && !container.textContent?.includes("Couldn't check.") })
      .toEqual({ before: { step: true, site: "https://fluxrouter.ai/home/memory?from=murage&ref=" + "a".repeat(16) }, retry: true, refused: true, done: true });
  } finally { account = "on"; await act(async () => root.unmount()); container.remove(); }
});

it("shows the effective choice after a failed refresh", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div"), root = createRoot(container);
  try {
    existing = true;
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    account = "unknown";
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    const text = container.textContent ?? "";
    expect({ active: text.includes("Saving and recall stay on"), retry: text.includes("Try again."), waiting: /One more step|Recall waits/.test(text) })
      .toEqual({ active: true, retry: true, waiting: false });
  } finally { account = "on"; existing = false; await act(async () => root.unmount()); }
});

it("names the deletes Flux has not confirmed, those of an earlier key apart, and nothing once all are confirmed", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div"), root = createRoot(container);
  const lines = () => ["flux-memory-forgets-waiting", "flux-memory-unconfirmed"].map(id => container.querySelector(`[data-testid="${id}"]`)?.textContent);
  try {
    open = { forgetsWaiting: 1, unconfirmed: 2 };
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    const both = lines();
    open = { forgetsWaiting: 0 };
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect({ both, none: lines() }).toEqual({ both: [
      "Flux has not confirmed 1 delete made with a Flux key you used before, so it may still keep that content. Only that key can delete it: connect it again and Murage asks again.",
      "Flux has not confirmed 2 deletes yet, so it may still keep that content. Murage keeps asking.",
    ], none: [undefined, undefined] });
  } finally { open = { forgetsWaiting: 0 }; await act(async () => root.unmount()); }
});

it("disconnecting the only key keeps the line that deletes are still open", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div"), root = createRoot(container);
  const seen = () => ({ line: container.querySelector('[data-testid="flux-memory-forgets-waiting"]')?.textContent?.startsWith("Flux has not confirmed 2 deletes") ?? false, choice: !!container.querySelector("#memory-use-flux") });
  try {
    keyPresent = false; open = { forgetsWaiting: 2 };
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    const left = seen();
    open = { forgetsWaiting: 0 };
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect({ left, none: seen() }).toEqual({ left: { line: true, choice: false }, none: { line: false, choice: false } });
  } finally { keyPresent = true; open = { forgetsWaiting: 0 }; await act(async () => root.unmount()); }
});

it("says Forgotten only when Flux has nothing open", () => {
  const done = { stored: true, pending: ["engine-sessions"] };
  for (const said of [forgetSentence({ ...done, fluxOpen: true }), forgetLeft({ fluxOpen: true })]) {
    expect(said).toContain("Flux has not confirmed every delete yet");
    expect(said).not.toMatch(/forgotten/i);
  }
  expect(forgetSentence(done)).not.toMatch(/forgotten/i);
  expect(forgetSentence({ stored: true, done: true, pending: [] })).toMatch(/forgotten/i);
  expect(forgetLeft({})).toBeUndefined();
});
