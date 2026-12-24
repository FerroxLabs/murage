// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// H282 (ASTRA :40576, MAIN-RULING :40584): a copy that stays is told only by Try again now's answer (server/conversation-deletion.ts
// mergeScopes), and packaged macOS pauses Sentinel (electron/sentinel-host.mjs), so the Health issue that held the only Try again now may
// never be raised. The real server, booted twice over the same data folder as in deletion-removed-truth-boot.test.ts row 2, owes a
// Codex copy that a login generation now keeps; with no Sentinel deletion issue open, the owner opens Settings > Engines (the real page,
// rendered with the real reducer and the preload bridge present, as in the packaged app), presses Try again now there, and reads which
// copy stays. The press goes to the real POST /api/deletions/retry; the retained files are untouched.
import { act, createElement, useSyncExternalStore } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness } from "../testing/dom-harness";
import { t } from "@/lib/i18n";
import type { AppState } from "@/state/store";
import { api as call, boot, cleanupWorlds, codexLine, deletedWithScope, loginGeneration, PAIR, pending, sleep, snapshot, stop, world, type Server } from "../../server/testing/removed-truth-world.ts";

const { link } = vi.hoisted(() => ({ link: { server: null as Server | null, state: null as unknown, listeners: new Set<() => void>() } }));
// The store's state and reducer are the real ones; only its transport is this test's: `api` sends the request to the booted server with
// the desktop's headers, as the packaged app's renderer does.
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  const dispatch = (action: Parameters<typeof original.reducer>[1]) => { link.state = original.reducer(link.state as AppState, action); for (const listener of link.listeners) listener(); };
  const subscribe = (listener: () => void) => { link.listeners.add(listener); return () => link.listeners.delete(listener); };
  return {
    ...original,
    useStore: () => ({ state: useSyncExternalStore(subscribe, () => link.state as AppState), dispatch, refreshInstances: async () => {}, flushBotPatches: async () => {} }),
    useStoreIfAny: () => ({ state: link.state as AppState, dispatch }),
    api: async (path: string, init?: { method?: string; body?: string }) => {
      const answer = await call(link.server!, init?.method ?? "GET", path, init?.body ? JSON.parse(init.body) : undefined);
      if (answer.status >= 400) throw Object.assign(new Error(`HTTP ${answer.status}`), { status: answer.status });
      return answer.body;
    },
  };
});
const { reducer, initialState } = await import("@/state/store");
const { EnginesSettings } = await import("./EnginesSettings");
const { AdvancedHost } = await import("./SettingsPrimitives");

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => {
  cleanup();
  document.body.replaceChildren();
  delete (globalThis as { muragebox?: unknown }).muragebox;
  link.server = null;
  link.listeners.clear();
  await cleanupWorlds();
});

const STAYS = `${PAIR.what}, in ${PAIR.where}.`;
const DELETION_ISSUE = "health.deletion.still-pending";

it("H282: with no Sentinel deletion issue, Settings > Engines offers Try again now on the owed Codex line, and its answer tells the copy that stays, files untouched", async () => {
  const w = world();
  const first = await boot(w.home);
  const a = await deletedWithScope(first, w, "Packaged");
  await stop(first);
  await a.release();
  loginGeneration(a.scope);
  const before = snapshot(a.scope);
  const second = await boot(w.home);
  await sleep(2_500);
  expect(pending(w.data).map((entry) => entry.id), "the start-up pass ended the record with a copy still there").toContain(a.recordId);
  await expect.poll(async () => (await codexLine(second))?.tryAgain, { timeout: 150_000, interval: 2_000, message: "GET /api/deletions/owed shows no Codex line" }).toBe(true);
  // no Sentinel deletion issue: the Health screen has no fold, so it has no Try again now (as on packaged macOS, Sentinel paused)
  const issues = (await call(second, "GET", "/api/sentinel/issues?state=open&limit=50")).body as { ok?: boolean; items?: Array<{ titleKey?: string }> } | null;
  expect((issues?.items ?? []).some((issue) => issue.titleKey === DELETION_ISSUE), "a Sentinel deletion issue is open, so this row proves nothing").toBe(false);

  // the renderer as the packaged app starts it: preload bridge present, the owed list read once (store.tsx GET /api/deletions/owed)
  link.server = second;
  (globalThis as { muragebox?: unknown }).muragebox = {};
  const owed = (await call(second, "GET", "/api/deletions/owed")).body as { notices?: unknown; rev?: unknown };
  link.state = reducer(initialState, { type: "deletionOwed", notices: owed.notices, rev: owed.rev });
  const container = document.createElement("div");
  document.body.append(container);
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(container);
  await act(async () => { root.render(createElement(AdvancedHost, null, createElement(EnginesSettings))); });
  const codex = (owed.notices as Array<{ id: string; text: string }>).find((notice) => notice.id === "owed:codex")!;
  expect(container.textContent, "Settings > Engines does not show the owed Codex line").toContain(codex.text);

  const label = t("ux.l2b.health.deletion.retry");
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent === label);
  expect(button, "Settings > Engines offers no Try again now: the copy that stays is never told without a Sentinel issue").toBeDefined();
  await act(async () => { button!.click(); });
  await expect.poll(() => [...container.querySelectorAll('[role="status"]')].map((item) => item.textContent).join(" | "), { timeout: 120_000, interval: 500, message: "the answer never told the copy that stays" }).toContain(STAYS);
  expect(container.textContent).not.toContain("Removed from Codex");
  expect(pending(w.data).map((entry) => entry.id), "told in the answer, the record ends").not.toContain(a.recordId);
  expect(snapshot(a.scope), "the retained copy was touched").toEqual(before);
  await act(async () => { root.unmount(); });
}, 300_000);
