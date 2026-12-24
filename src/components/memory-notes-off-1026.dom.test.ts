// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// q1026-memsettings GUARD-OFF: with the core switched OFF (no MURAGE_MEMCORE), the same shipped Settings > Memory page draws no Saved notes
// card and no error for it: the server knows no notes-list action then (400 INVALID_MEMORY_ARGUMENTS) and the card stays out of the way.
// A guard of the new card, not a fix witness: the base has no card, so it is green there by construction (CHECKLIST.md).
// Companion of memory-notes-1026.dom.test.ts (the switch-on rows): the shipped SettingsModal on the Memory page inside the real
// StoreProvider, every request over HTTP to a started server. Only the surface detector is fixed to "desktop".
// Owners: this guard and src/components/MemoryNotesCard.tsx = lane q1026-memsettings.
import { StrictMode, act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

vi.mock("@/lib/use-surface", () => ({ useSurfaceState: () => ({ desktop: true, confirmed: true }), useDesktopSurface: () => true }));

let fixture: VerificationServer, root: Root, host: HTMLElement;
const realFetch = globalThis.fetch;
const card = () => document.querySelector<HTMLElement>('[data-testid="memory-notes"]');
/** Waits for `check`; `soft` gives up quietly so the row's own assertion says what is missing (a base without the card). */
async function until(check: () => boolean, what: string, soft = false) {
  const deadline = Date.now() + 20_000;
  while (!check()) { if (Date.now() > deadline) { if (soft) return; throw Error(`timed out: ${what}`); } await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); }); }
}

beforeAll(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 120_000, instrumentationSource: `
    // the switch stays off: nothing sets MURAGE_MEMCORE
  ` });
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => realFetch(typeof input === "string" ? new URL(input, fixture.info.url) : input, init));
  vi.stubGlobal("EventSource", class { onopen = null; onerror = null; onmessage = null; close() {} });
  const { setSettingsMode } = await import("@/lib/settings-mode");
  setSettingsMode("advanced");
  const { StoreProvider, useStore } = await import("@/state/store");
  const { SettingsModal } = await import("./SettingsModal");
  const { LazyOverlay } = await import("./LazyOverlay");
  let opened = false;
  function Open() {
    const { state, dispatch } = useStore();
    if (state.hydrated && !opened) { opened = true; queueMicrotask(() => dispatch({ type: "toggleAppSettings", open: true, section: "memory" })); }
    return state.appSettingsOpen ? h(LazyOverlay, { name: "settings", kind: "window", covers: "always", onDismiss: () => {}, onRetry: () => {} }, h(SettingsModal)) : null;
  }
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  // mounted as src/main.tsx mounts the app: inside StrictMode (effects run mount, cleanup, mount)
  await act(async () => root.render(h(StrictMode, null, h(StoreProvider, null, h(Open)))));
  // setup ends when the shipped Memory page is drawn (its overview card); whether the notes card is on it is the rows' question
  await until(() => Boolean(document.getElementById("memory-status-heading")), "the Settings Memory page is drawn");
  // the card draws "Loading" until its own request answers; then it is gone, or (wrongly) still there with an error
  await until(() => !card(), "the Saved notes card has answered", true);
}, 180_000);
afterAll(async () => { await act(async () => root?.unmount()); await fixture?.close(); vi.unstubAllGlobals(); });

it("GUARD-OFF: with the core switched off the Memory page has no Saved notes card and no error from it", async () => {
  expect({ page: Boolean(document.getElementById("memory-status-heading")), card: Boolean(card()), shown: document.getElementById("memory-notes-heading")?.textContent ?? "" }).toEqual({ page: true, card: false, shown: "" });
});
