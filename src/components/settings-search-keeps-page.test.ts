// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// U34: typing in the Settings search hides the open page instead of unmounting
// it, so an unsaved skill draft (or any other page's typed words) is still there
// when the search is cleared.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const modal = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "SettingsModal.tsx"), "utf8");
const pane = modal.slice(modal.indexOf("<BoxBody ref={paneRef}"));

describe("Settings search and the open page", () => {
  it("does not swap the page out for the results", () => {
    expect(pane).not.toMatch(/\{q \? <SettingsSearchResults[^}]*\/> : <>/);
    expect(pane).toContain("{q && <SettingsSearchResults");
  });

  it("keeps the page mounted, hidden while a search is showing", () => {
    // One body, drawn by the window here and by the settings page (settings-frame).
    expect(pane).toContain("{pageBody}");
    expect(modal).toMatch(/<div data-settings-page-body hidden=\{q \? true : undefined\} className=\{q \? "hidden" : "contents"\}>/);
    const body = modal.slice(modal.indexOf("data-settings-page-body"));
    expect(body).toContain("SettingsPageMount");
    expect(readFileSync(new URL("./settings/page-registry.tsx", import.meta.url), "utf8")).toContain('connections: () => import("./pages/ConnectionsPage")');
  });
});

describe("the Settings focus trap while a search hides the page", () => {
  // A stand-in for a control: `closest` answers from the ancestors listed for it.
  const control = (ancestors: Record<string, object>, tagName = "BUTTON", parentElement: object | null = null) =>
    ({ tagName, parentElement, closest: (selector: string) => ancestors[selector] ?? null }) as unknown as Element;
  // Stand-ins carry their computed display as `display`, for the engines with no checkVisibility.
  beforeEach(() => vi.stubGlobal("getComputedStyle", (element: { display?: string }) => ({ display: element.display ?? "block" })));
  afterEach(() => vi.unstubAllGlobals());

  it("skips what styles alone hide, with checkVisibility", async () => {
    const { inSettingsTabOrder } = await import("./SettingsModal");
    const unused = () => { throw new Error("computed styles read although the browser has checkVisibility"); };
    vi.stubGlobal("getComputedStyle", unused);
    expect(inSettingsTabOrder(Object.assign(control({}), { checkVisibility: () => false }))).toBe(false);
    expect(inSettingsTabOrder(Object.assign(control({}), { checkVisibility: () => true }))).toBe(true);
  });

  it("skips what styles alone hide without checkVisibility (iOS before 17.4), on the control or any ancestor", async () => {
    const { inSettingsTabOrder } = await import("./SettingsModal");
    expect(inSettingsTabOrder(Object.assign(control({}), { display: "none" }))).toBe(false);
    const strip = { display: "none", parentElement: null };
    expect(inSettingsTabOrder(control({}, "BUTTON", { display: "block", parentElement: strip }))).toBe(false);
    expect(inSettingsTabOrder(control({}, "BUTTON", { display: "block", parentElement: { display: "contents", parentElement: null } }))).toBe(true);
  });

  it("skips controls inside the hidden page, so Tab cannot leave the dialog", async () => {
    const { inSettingsTabOrder } = await import("./SettingsModal");
    expect(inSettingsTabOrder(control({ "[hidden]": {} }))).toBe(false);
    expect(inSettingsTabOrder(control({}))).toBe(true);
  });

  it("still keeps a folded section's summary and skips its contents", async () => {
    const { inSettingsTabOrder } = await import("./SettingsModal");
    const folded = {};
    expect(inSettingsTabOrder(control({ "details:not([open])": folded }, "SUMMARY", folded))).toBe(true);
    expect(inSettingsTabOrder(control({ "details:not([open])": folded }))).toBe(false);
  });

  it("filters the trap's stops through that rule", () => {
    // R2b/U34 in window-layers.dom.test.ts drives actual Settings Tab in both directions.
    const engine = readFileSync(new URL("../lib/focus-trap.ts", import.meta.url), "utf8");
    const targets = readFileSync(new URL("../lib/return-focus.ts", import.meta.url), "utf8");
    expect(engine).toContain("container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(element =>");
    expect(engine).toContain("usableFocusTarget(element)");
    expect(targets).toContain("!target.closest('[hidden]')");
    expect(targets).toContain("target.getClientRects().length > 0");
  });
});
