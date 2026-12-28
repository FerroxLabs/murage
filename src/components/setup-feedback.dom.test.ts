// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { BrowserSetupList } from "./BrowserSetupList";
import { BotReviewSheet } from "./BotReviewSheet";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), desktop: true as boolean | undefined }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => fixture.desktop }));
vi.mock("@/state/store", () => ({ api: fixture.api, useStore: () => ({ dispatch: fixture.dispatch }) }));
vi.mock("./BrowserApprovalMode", () => ({ useBrowserApprovalMode: () => ({ known: true, mode: "step", view: () => null }) }));
vi.mock("./BrowserApprovedSites", () => ({ BrowserApprovedSites: () => null }));
vi.mock("./BrowserActivityLog", () => ({ BrowserActivityLog: () => null }));
vi.mock("./BrowserPreflight", () => ({ BrowserPreflight: () => null }));
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => { cleanup(); vi.useRealTimers(); fixture.api.mockReset(); fixture.dispatch.mockReset(); fixture.desktop = true; });

it.each([false, undefined])("skips browser setup until desktop is confirmed (desktop: %s)", async desktop => {
  fixture.desktop = desktop;
  fixture.api.mockResolvedValue({ bots: [{ id: "bot", name: "Fixture" }] });
  const { container, rerender } = mount(h(BrowserSetupList, { botId: "bot" }));
  await settle();
  expect(fixture.api).not.toHaveBeenCalled();
  expect(container.textContent).toBe("");

  fixture.desktop = true;
  rerender(h(BrowserSetupList, { botId: "bot" }));
  await settle();
  expect(fixture.api).toHaveBeenCalledWith("/api/browser-choice/setup-list");
  expect(container.querySelector("button")).not.toBeNull();
});

it("shows a setup-list failure even before any bots were loaded", async () => {
  fixture.api.mockRejectedValue(new Error("Setup list unavailable"));
  const { container } = mount(h(BrowserSetupList, { botId: "bot" }));
  await settle();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Setup list unavailable");
});

// The single-profile auto-setup cases were removed with the effect they tested: opening the Access page no longer pairs a lone
// profile (ASTRA q1026-browser-ui 41a74205ab H1, LEDGER B06); its no-pairing witness is UI-W24 in browser-ui-1026.dom.test.ts.

it("preserves both the review action failure and a failed refresh", async () => {
  fixture.api.mockResolvedValueOnce({ surface: "computer", digest: "fixture", spec: { id: "bot", name: "Fixture", role: "", instructions: "", section: "", tasks: [], alwaysAllow: [], staged: null, pendingRevision: null } })
    .mockRejectedValueOnce(new Error("Discard unavailable"))
    .mockRejectedValueOnce(new Error("Review refresh unavailable"));
  const { container } = mount(h(BotReviewSheet, { botIds: ["bot"] }));
  await settle();
  const discard = [...container.querySelectorAll("button")].find(button => button.textContent === "Discard")!;
  expect(discard).toBeDefined();
  await act(async () => { discard.click(); });
  const line = container.querySelector('[role="alert"]')?.textContent;
  expect(line).toContain("Discard unavailable");
  expect(line).toContain("Review refresh unavailable");
});
