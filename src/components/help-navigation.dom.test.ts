// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, press, settle } from "../testing/dom-harness";
import { feedbackEnvelopeForScreen, resolveHelpScreen } from "../lib/screen-envelope";
import { chatsGenHello } from "../lib/chats-gen";
import { HelpPanel } from "./help/HelpPanel";
import { SidebarYouMenu } from "./SidebarYouMenu";
import { SearchResults } from "./SearchResults";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";
import { setLocale, t } from "../lib/i18n";
import { localeChoices } from "../locales";
import { WhatsNewDialog } from "./WhatsNewDialog";

const api = vi.hoisted(() => vi.fn());
vi.mock("../state/store", async original => {
  const store = await original<typeof import("../state/store")>();
  return { ...store, api, useStore: () => ({ state: store.initialState, dispatch }) };
});
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); vi.useRealTimers(); });
const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label);
const screen = resolveHelpScreen({ activeView: "routines", connected: true });
const help = {
  title: "Routines", entry: screen.entry, params: screen.params, envelope: feedbackEnvelopeForScreen(screen),
  surface: "desktop" as const, noEngine: false, onClose: vi.fn(), onOpenEngines: vi.fn(), onAskBot: vi.fn(),
};

it("You opens shortcuts by keyboard through More and returns focus", async () => {
  const open = vi.fn();
  const items = [{ key: "health", label: "Health", icon: null, onSelect: vi.fn() },
    { key: "keyboard-shortcuts", label: "Keyboard shortcuts", icon: null, onSelect: open }];
  mount(h(SidebarYouMenu, { items, name: "Alex", initials: "A" }));
  const trigger = document.querySelector("button")!;
  await act(async () => { trigger.click(); await import("./SidebarYouMenuPanel"); });
  await settle();
  press("ArrowDown");
  expect(document.activeElement?.textContent).toBe("More");
  press("ArrowRight");
  expect(document.activeElement?.textContent).toBe("Keyboard shortcuts");
  press("Escape");
  expect(document.activeElement?.textContent).toBe("More");
  press("ArrowRight");
  act(() => button("Keyboard shortcuts")!.click());
  expect(open).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(trigger);
});

it("empty help search can return to the same unsent question", async () => {
  vi.useFakeTimers();
  mount(h(HelpPanel, { ...help, askSlot: h("textarea"), search: async () => [], initialSearch: "missing" }));
  await act(async () => vi.advanceTimersByTimeAsync(500));
  const draft = document.querySelector("textarea")!;
  draft.value = "keep this";
  expect(draft.getClientRects().length > 0).toBe(false);
  act(() => button("Open help for this screen")!.click());
  expect(document.querySelector("textarea")?.value).toBe("keep this");
  expect(draft.getClientRects().length > 0).toBe(true);
});

it("with no engine, Help offers Engines even when the Ask slot is provided", () => {
  mount(h(HelpPanel, { ...help, noEngine: true, askSlot: h("textarea") }));
  expect(button("Open Engines")).toBeTruthy();
  act(() => button("Open Engines")!.click());
  expect(help.onOpenEngines).toHaveBeenCalledOnce();
  expect(document.querySelector("textarea")).toBeNull();
});

it("feedback names its choice group and previews the selected fixed response", () => {
  mount(h(HelpPanel, { ...help, initialFeedbackOpen: true }));
  const group = document.querySelector('[role="radiogroup"]');
  expect(group?.getAttribute("aria-label")).toContain("anything you couldn't find");
  act(() => group!.querySelector<HTMLInputElement>("input")!.click());
  expect(document.querySelector("pre")?.textContent).toContain("complicated");
});

it("message search keeps diagnostics private and retries the same query", async () => {
  vi.useFakeTimers();
  const gen = { epoch: "current", rev: 1 };
  chatsGenHello(gen);
  api.mockRejectedValueOnce(new Error("server detail")).mockResolvedValue({ hits: [], gen });
  mount(h(SearchResults, { query: "garden", onLanded: vi.fn() }));
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(document.body.textContent).not.toContain("server detail");
  act(() => button("Try again")!.click());
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(api).toHaveBeenLastCalledWith("/api/search?view=chats&q=garden&limit=40");
  expect(document.body.textContent).toContain('No messages match "garden"');
});

it("shortcut search is discoverable as search and focuses on open", () => {
  mount(h(KeyboardShortcutsDialog, { open: true, onClose: vi.fn() }));
  expect(document.activeElement?.matches('input[type="search"]')).toBe(true);
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Search shortcuts");
});

it("switches the release highlights and image descriptions with the app language", async () => {
  api.mockResolvedValue({ available: false });
  const highlights = async (code: string) => {
    expect(await setLocale(code)).toBe(code);
    mount(h(WhatsNewDialog, { open: true, version: "1.0.28", releaseNotesUrl: "", onClose: vi.fn(), onAction: vi.fn() }));
    const hero = document.querySelector("[data-whats-new-card=hero]")!;
    const copy = [hero.querySelector("h2")!.textContent, hero.querySelector("p")!.textContent, hero.querySelector("img")!.alt, hero.querySelector('[data-kind="primary"]')!.textContent];
    press("ArrowRight");
    const tiles = document.querySelectorAll("[data-whats-new-tile]");
    copy.push(document.querySelector("[data-whats-new-card=highlights] h2")!.textContent);
    for (const tile of tiles) copy.push(tile.querySelector("img")!.alt, ...Array.from(tile.querySelectorAll("span > span"), span => span.textContent).filter(Boolean));
    expect.soft(copy[1], code).toBe(t("ux.relwords.body"));
    if (code === "en") expect.soft(document.querySelector("[data-whats-new-tile=needsYou]")?.textContent).toMatch(/In Needs you[^.]*Approve all/);
    expect.soft(document.querySelector("[data-whats-new-tile=engines]")?.textContent).toContain(t("ux.face-picker.flux"));
    cleanup();
    return copy;
  };
  try {
    const english = await highlights("en");
    for (const { code } of localeChoices) {
      if (code === "en") continue;
      const translated = await highlights(code);
      expect.soft(translated.every((part, i) => part && part !== english[i]), code).toBe(true);
    }
  } finally { await setLocale("en"); }
});

it.each([["1.0.26", 3], ["1.0.28", 2]] as const)("What's new announces progress when paging through %s with the keyboard", (version, total) => {
  api.mockResolvedValue({ available: false });
  mount(h(WhatsNewDialog, { open: true, version, releaseNotesUrl: "", onClose: vi.fn(), onAction: vi.fn() }));
  press("ArrowRight");
  expect(document.querySelector('[role="status"]')?.textContent).toBe(`2 of ${total}`);
  press("ArrowLeft");
  expect(document.querySelector('[role="status"]')?.textContent).toBe(`1 of ${total}`);
});

const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../lib/use-surface", async original => ({
  ...await original<typeof import("../lib/use-surface")>(), useDesktopSurface: () => true,
}));

it("at the message limit See all opens Chats with the search words", async () => {
  vi.useFakeTimers();
  const gen = { epoch: "current", rev: 2 };
  chatsGenHello(gen);
  const hits = Array.from({ length: 40 }, (_, messageId) => ({
    messageId, threadId: "room", name: "Team", at: Date.now(), snippet: "garden", matchStart: 0, matchLength: 6, onActivePath: true,
  }));
  api.mockResolvedValue({ hits, gen });
  const onLanded = vi.fn();
  mount(h(SearchResults, { query: " garden ", onLanded }));
  await act(async () => vi.advanceTimersByTimeAsync(600));
  expect(document.body.textContent).toContain("Team");
  const all = button("See all matches in Chats");
  expect(all).toBeTruthy();
  act(() => all!.click());
  expect(dispatch).toHaveBeenCalledWith({ type: "showAllChats", query: "garden" });
  expect(onLanded).toHaveBeenCalledOnce();
});

it("desktop message search offers Files even with no matches", async () => {
  vi.useFakeTimers();
  const gen = { epoch: "current", rev: 3 };
  chatsGenHello(gen);
  api.mockResolvedValue({ hits: [], gen });
  const onLanded = vi.fn();
  mount(h(SearchResults, { query: "garden", onLanded }));
  await act(async () => vi.advanceTimersByTimeAsync(600));
  const open = button("Open Files");
  expect(open).toBeTruthy();
  const files = vi.fn();
  window.addEventListener("murage:open-files", files, { once: true });
  act(() => open!.click());
  expect(files).toHaveBeenCalledOnce();
  expect(onLanded).toHaveBeenCalledOnce();
});
