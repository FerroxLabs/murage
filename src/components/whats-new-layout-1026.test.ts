// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-wnlayout (MAIN-RULING r168 F1, Sean's pre-test 12-22): the 1.0.26 page was "one thing then a giant list".
// It takes the house layout again (0.1.61, 1.0.2, 1.0.6): one big thing, a window of six tiles, then a short
// summary, some bullets and the release notes link. The full list since 1.0.19 stays on the page, folded away.
// Its headline no longer sells "a suggested next step with a tap": Suggest next steps is off until the owner
// turns it on (shared/suggested-next.ts suggestsNextSteps).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

Object.assign(globalThis, {
  window: Object.assign((globalThis as { window?: object }).window ?? {}, { dispatchEvent: vi.fn(), addEventListener: () => {}, removeEventListener: () => {} }),
  requestAnimationFrame: () => 0,
  document: { getElementById: () => null },
});
const { WhatsNewCard } = await import("./WhatsNewDialog");
const { WHATS_NEW_PAGES, whatsNewCards, whatsNewContent } = await import("./whats-new-pages");
const { runWhatsNewAction } = await import("./WhatsNewHost");
const { whatsNewPage } = await import("@/lib/whats-new");
const { suggestsNextSteps } = await import("../../shared/suggested-next");

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const draw = (index: number, version = "1.0.26") => renderToStaticMarkup(createElement(WhatsNewCard, { index, version, releaseNotesUrl: whatsNewPage(version)?.releaseNotesUrl ?? "", onNext: () => {}, onClose: () => {}, onAction: () => {} }));
/** What shows before anything is unfolded: the markup with every closed <details> body taken out. */
const visible = (html: string) => html.replace(/<details(?![^>]*\sopen)[^>]*>[\s\S]*?<\/details>/g, (block) => block.match(/<summary[\s\S]*?<\/summary>/)?.[0] ?? "");
const bullets = (html: string) => [...visible(html).matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((match) => text(match[1]!));

describe("q1026-wnlayout: 1.0.26's What's new in the house layout", () => {
  it("is one big thing, then six tiles, then the rest", () => {
    const page = whatsNewContent("1.0.26")!;
    expect(whatsNewCards(page)).toEqual(["hero", "highlights", "more"]);
    expect(page.tiles.length).toBe(6);
    const tiles = draw(1);
    expect(tiles).toContain('data-whats-new-card="highlights"');
    expect(tiles.match(/data-whats-new-tile=/g)?.length).toBe(6);
  });

  it.each(["1.0.26", "1.0.27", "1.0.28", "1.0.29"])("sends every %s tile and the hero button somewhere in the app", (version) => {
    const page = whatsNewContent(version)!;
    for (const action of [page.hero.action, ...page.tiles.map((tile) => tile.action)]) {
      const dispatch = vi.fn();
      expect({ action, went: runWhatsNewAction(action, dispatch, () => {}), dispatched: dispatch.mock.calls.length > 0 }).toEqual({ action, went: true, dispatched: true });
    }
  });

  it("sends the 1.0.27 drive tile to Settings, Storage, where the room left is shown", () => {
    const tile = whatsNewContent("1.0.27")!.tiles.find((one) => one.title.startsWith("Drive full?"))!;
    const dispatch = vi.fn();
    expect(runWhatsNewAction(tile.action, dispatch, () => {})).toBe(true);
    expect(dispatch.mock.calls).toEqual([[{ type: "toggleAppSettings", open: true, section: "storage" }]]);
  });

  it("sends each 1.0.28 button to the place its words name", () => {
    const page = whatsNewContent("1.0.28")!, went = (action: Parameters<typeof runWhatsNewAction>[0]) => { const dispatch = vi.fn(); runWhatsNewAction(action, dispatch, () => {}); return dispatch.mock.calls.flat(); };
    const settings = (section: string) => [{ type: "toggleAppSettings", open: true, section }];
    expect([page.hero, ...page.tiles].map((one) => went(one.action))).toEqual([settings("general"), settings("engines"), [{ type: "showNeedsYou" }], settings("backups"), [{ type: "showRoutines" }]]);
    expect(page.more.length).toBeLessThanOrEqual(10);
  });

  it("ends on a short summary, some bullets and the release notes link, with the long list folded away", () => {
    const more = draw(2);
    expect(more).toContain('data-whats-new-card="more"');
    const shown = bullets(more);
    expect(shown.length).toBeGreaterThanOrEqual(4);
    expect(shown.length).toBeLessThanOrEqual(12);
    expect(more).toMatch(/data-whats-new-summary[^>]*>[^<]{20,260}</);
    expect(visible(more)).toContain('href="https://github.com/FerroxLabs/murage-releases/releases/tag/v1.0.26"');
    // the whole list since 1.0.19 is still on the page, closed until asked for
    expect(more).toMatch(/<details\b(?![^>]*\sopen)[^>]*data-whats-new-all/);
    expect(text(more)).toContain("1.0.20: Reconnect connected apps from one line that lists each app that needs you to sign in again.");
  });

  it.each(Object.keys(WHATS_NEW_PAGES))("%s: the list card shows a few lines, and every change is folded under them (ASK-12-22-4)", (version) => {
    const page = whatsNewContent(version)!, card = draw(whatsNewCards(page).indexOf("more"), version);
    expect(bullets(card).length).toBeLessThanOrEqual(page.moreShort?.length ?? 6);
    expect([...card.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/g)].map((match) => text(match[1]!))).toEqual(expect.arrayContaining(page.more.map((line) => text(line))));
    if (page.more.length > 6) expect(card).toMatch(/<details\b(?![^>]*\sopen)[^>]*data-whats-new-all/);
  });

  it("keeps the original 1.0.26 offer while current steps default on", () => {
    expect(suggestsNextSteps(undefined, true)).toBe(true);
    expect(suggestsNextSteps(false, true)).toBe(false);
    const page = whatsNewContent("1.0.26")!;
    expect(`${page.hero.title} ${page.hero.body}`).not.toMatch(/suggest|next step with a tap/i);
    // where the page names the suggestions, it says how to turn them on
    for (const line of [...page.more, ...(page.moreShort ?? []), ...page.tiles.map((tile) => tile.body)]) {
      if (/next steps? under/i.test(line)) expect(line, line).toMatch(/Turn on Suggest next steps/);
    }
  });
});
