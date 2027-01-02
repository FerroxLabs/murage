// The note a turn leaves when it ran without its browser: one quiet status
// line with the reason, never a card or an action.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
// The row's action button reads the store (BrowserRecoveryAction); a static render has no provider.
vi.mock("@/state/store", async importOriginal => ({ ...await importOriginal<typeof import("@/state/store")>(), useStore: () => ({ state: { bots: [] }, dispatch: () => {} }) }));
import { BrowserUnavailableRow } from "./BrowserUnavailableRow";
import { codedBrowserReason } from "../../shared/browser-choice-eligibility";
import { timelineEvents } from "@/lib/taskTimeline";
import { BROWSER_EXTENSION_PAUSED_REASON, BROWSER_CHECK_FAILED_REASON, BROWSER_CHECKING_REASON, browserUnavailableActivityName, USER_CHROME_UNREACHABLE_REASON } from "../../shared/browser-unavailable";

describe("browser unavailable note", () => {
  it("says what happened in plain words, with the technical reason tucked into details", () => {
    const markup = renderToStaticMarkup(createElement(BrowserUnavailableRow, { reason: "agent-browser command timed out" }));
    expect(markup).toContain('role="status"');
    expect(markup).toContain("The browser didn&#x27;t start in time, so this turn ran without it. It&#x27;ll try again next turn.");
    expect(markup).not.toContain("Browser unavailable this turn");
    expect(markup).toMatch(/<details[^>]*><summary[^>]*>Details<\/summary>[^]*agent-browser command timed out[^]*<\/details>/);
    expect(markup).not.toContain("<button");
    expect(markup).not.toMatch(/Models &amp; engines|Open Settings|Provider settings|hit a problem|Retry/);
  });

  it("wraps at word boundaries, breaking only a token too long for the line", () => {
    // `break-all` split ordinary words mid-word at 390px ("com / mand").
    const markup = renderToStaticMarkup(createElement(BrowserUnavailableRow, { reason: "agent-browser command timed out" }));
    expect(markup).not.toContain("break-all");
    expect(markup).toContain("[overflow-wrap:anywhere]");
  });

  it("tells a Use my Chrome owner how to reach their Chrome", () => {
    const markup = renderToStaticMarkup(createElement(BrowserUnavailableRow, { reason: USER_CHROME_UNREACHABLE_REASON }));
    expect(markup).toContain("Your Chrome isn&#x27;t reachable, so this turn ran without a browser. Open Chrome and turn on remote debugging at chrome://inspect/#remote-debugging.");
    expect(markup).not.toContain("<details");
  });

  it("reads as an observed note in the task timeline, not a failed tool", () => {
    const [event] = timelineEvents([{ id: "m1", at: 1, kind: "activity", role: "bot", tool: { name: browserUnavailableActivityName("agent-browser command timed out"), ok: true } }]);
    expect(event).toMatchObject({ label: "The browser didn't start in time, so this turn ran without it. It'll try again next turn.", state: "observed" });
  });

  it("shows the browser check as progress, not as a failure, with no details", () => {
    const markup = renderToStaticMarkup(createElement(BrowserUnavailableRow, { reason: BROWSER_CHECKING_REASON }));
    expect(markup).toContain("Checking the browser before this turn starts.");
    expect(markup).not.toMatch(/couldn&#x27;t start|ran without it|<details/);
  });

  it("says a check that errored did not finish and to try again, with no details", () => {
    const markup = renderToStaticMarkup(createElement(BrowserUnavailableRow, { reason: BROWSER_CHECK_FAILED_REASON }));
    expect(markup).toContain("The browser check didn&#x27;t finish. Try again in a moment.");
    expect(markup).not.toContain("<details");
    expect(markup).not.toMatch(/next turn|didn&#x27;t use the browser/);
  });
});

it("SABLE-LIVE: a paused browser speaks for the bot and names the Resume step, with no details or couldn't start", () => {
  const markup = renderToStaticMarkup(createElement(BrowserUnavailableRow, { reason: BROWSER_EXTENSION_PAUSED_REASON, botName: "Sable" }));
  expect(markup).toContain("I&#x27;m paused in your Chrome. Press Resume in the Murage side panel in Chrome, then ask again.");
  expect(markup).not.toContain("couldn");
  expect(markup).not.toContain("<details");
});

// LEDGER B14 (MAIN-NOTE 2026-12-09T18:12:19Z): the waiting card's engine text ('Run agent-browser tab new <url>') never reaches the owner.
it("UI-W25 a coded browser card (Chrome waiting for Allow) shows its plain sentence and action, never the engine text under Details", () => {
  const markup = renderToStaticMarkup(createElement(BrowserUnavailableRow, { reason: codedBrowserReason("allow_not_given", "tab_gone: Run agent-browser tab new https://example.test", 0), botName: "Sable" }));
  expect(markup, "setup: the waiting card rendered").toContain("Chrome is waiting for your permission");
  expect(markup).not.toMatch(/agent-browser|<details/);
});
