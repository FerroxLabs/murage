// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appCountLabel, appCountParts, appsClaimFor, catalogNotice, catalogSections, collapseDuplicateCards, connectedCards, inCategory, rankCategories, type AppCard, type CatalogFallbackReason } from "./app-catalog";

describe("the live app count", () => {
  it("rounds down so the claim stays true", () => {
    expect(appCountLabel(1_600)).toBe("1,600+ apps");
    expect(appCountLabel(1_634)).toBe("1,600+ apps");
    expect(appCountLabel(1_599)).toBe("1,500+ apps");
    expect(appCountLabel(42)).toBe("42 apps");
    expect(appCountLabel(null)).toBeNull();
    expect(appCountLabel(0)).toBeNull();
  });
  it("uses the standing claim until the service reports a count", () => {
    // MAIN RULING 2026-11-14 copy-consist: exercise a count-free fallback with the same equality check.
    expect(appsClaimFor(null, "apps, including Gmail")).toBe("apps, including Gmail");
    expect(appsClaimFor(1_523, "x")).toBe("1,500+ apps, including Gmail, Slack, Notion and GitHub");
  });
});

describe("every catalog fallback says why and offers Retry (Part A)", () => {
  const reasons: CatalogFallbackReason[] = ["no-backend", "timeout", "cancelled", "network", "http", "auth", "rate-limited", "bad-response", "incomplete", "identity"];
  it.each(reasons)("%s", (reason) => {
    const notice = catalogNotice({ source: "curated", reason });
    expect(notice).toMatchObject({ tone: "warning", retry: true });
    expect(notice!.title).toBe("You see the featured apps only");
    expect(notice!.text).toMatch(/^\S/);
    expect(notice!.text).not.toMatch(/composio|connected-apps service|—/i);
  });
  it("says how much arrived when the list stopped part way", () => {
    expect(catalogNotice({ source: "curated", reason: "incomplete", detail: { loaded: 1_000, total: 1_600 } }))
      .toMatchObject({ title: "You see the featured apps only", text: "The full list stopped loading after 1,000 of 1,600 apps." });
  });
  it("names a saved copy served because a check failed", () => {
    expect(catalogNotice({ source: "cache", reason: "http" })).toMatchObject({ retry: true, title: "You see the app list saved earlier", text: "There was a problem sending the full list." });
  });
  it("is quiet for a complete catalog, and plain while still loading", () => {
    expect(catalogNotice({ source: "api" })).toBeNull();
    expect(catalogNotice({ source: "cache" })).toBeNull();
    expect(catalogNotice({ source: "curated", reason: "loading" })).toMatchObject({ tone: "muted", retry: false });
  });
});

describe("the Connected tab is built from the inventory (Part B)", () => {
  it("shows every connection, with a monogram for an app no list carries", () => {
    const status = {
      gmail: { connected: true },
      googlesuper: { connected: true, accounts: [{}] },
      freshdesk: { connected: false, accounts: [{}] },
      notion: { connected: false },
      composio_search: { connected: true },
    };
    const cards = connectedCards(status, [[{ slug: "gmail", label: "Gmail", blurb: "", logo: null, domain: null }], null]);
    expect(cards.map(card => card.slug)).toEqual(["freshdesk", "gmail", "googlesuper"]);
    expect(cards.find(card => card.slug === "googlesuper")).toMatchObject({ label: "Googlesuper", logo: null });
  });
});

describe("audit round 1: the Browse all count keeps its thousands", () => {
  it("is the whole number", () => {
    expect(appCountLabel(1_634)).toBe("1,600+ apps");
  });
});

describe("the app count takes the right plural in every language", () => {
  it("one app is not '1 apps'", () => {
    expect(appCountLabel(1)).toBe("1 app");
    expect(appCountLabel(2)).toBe("2 apps");
    expect(appCountParts(1)).toEqual({ form: "one", count: "1" });
    expect(appCountParts(1_634)).toEqual({ form: "plus", count: "1,600" });
    expect(appCountParts(0)).toBeNull();
  });
  it("every pack has the plural and Browse all keys", () => {
    const root = join(__dirname, "..", "locales");
    for (const code of ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"]) {
      const pack = JSON.parse(readFileSync(join(root, `${code}.json`), "utf8")) as Record<string, string>;
      for (const form of ["one", "other", "plus"]) {
        expect(pack[`plugins.appCount.${form}`], `${code} appCount.${form}`).toContain("{count}");
        expect(pack[`plugins.browseAll.${form}`], `${code} browseAll.${form}`).toContain("{count}");
      }
      expect(pack["plugins.browseAll.fallback"], code).toBeTruthy();
      expect(pack["settings.pageSelectAria"], code).toBeTruthy();
    }
  });
});

describe("connected apps grouped by category (item 152)", () => {
  const app = (slug: string, categories?: string[]): AppCard => ({ slug, label: slug, blurb: "", logo: null, domain: null, ...(categories ? { categories } : {}) });
  const apps = [
    app("slack", ["Communication"]), app("gmail", ["Communication", "Email"]), app("discord", ["Communication"]),
    app("github", ["Developer tools"]), app("linear", ["Developer tools", "Project management"]),
    app("notion", ["Productivity"]), app("none"),
  ];

  it("ranks groups by app count, ties alphabetical, with the rest under More", () => {
    expect(rankCategories(apps, 2)).toEqual({ inline: ["Communication", "Developer tools"], more: ["Email", "Productivity", "Project management"] });
    expect(rankCategories(apps)).toEqual({ inline: ["Communication", "Developer tools", "Email", "Productivity", "Project management"], more: [] });
  });

  it("counts an app once per group and matches groups without case", () => {
    expect(rankCategories([app("a", ["Chat", "chat"])]).inline).toEqual(["Chat"]);
    expect(inCategory(apps[0]!, "communication")).toBe(true);
    expect(inCategory(apps[0]!, "")).toBe(false);
    expect(inCategory(apps[6]!, "Communication")).toBe(false);
  });

  it("puts connected apps first, then busy-group previews without repeating them, then everything", () => {
    const sections = catalogSections(apps, new Set(["slack"]), { previews: 2, perPreview: 2 });
    expect(sections.map((section) => section.id)).toEqual(["connected", "category:Communication", "category:Developer tools", "all"]);
    expect(sections[0]!.apps.map((a) => a.slug)).toEqual(["slack"]);
    expect(sections[1]!.apps.map((a) => a.slug)).toEqual(["gmail", "discord"]);
    expect(sections[3]!.apps).toHaveLength(apps.length);
  });

  it("leaves empty sections out, and is just connected plus everything when the service sends no categories", () => {
    expect(catalogSections([], new Set()).length).toBe(0);
    const plain = [app("a"), app("b")];
    expect(catalogSections(plain, new Set(["a"])).map((section) => section.id)).toEqual(["connected", "all"]);
    expect(catalogSections(plain, new Set()).map((section) => section.id)).toEqual(["all"]);
  });
});

describe("one card per real app", () => {
  const card = (slug: string, label = "Market Twin US", blurb = "Trade on prediction markets"): AppCard => ({ slug, label, blurb, logo: null, domain: null });

  it("collapses identical name and description to the slug matching the name", () => {
    expect(collapseDuplicateCards([card("market_twin"), card("market_twin_us"), card("gmail", "Gmail", "Mail")]).map((c) => c.slug)).toEqual(["market_twin_us", "gmail"]);
  });

  it("keeps a connected slug, or both when both are connected", () => {
    const pair = [card("market_twin"), card("market_twin_us")];
    expect(collapseDuplicateCards(pair, new Set(["market_twin"])).map((c) => c.slug)).toEqual(["market_twin"]);
    expect(collapseDuplicateCards(pair, new Set(["market_twin", "market_twin_us"]))).toHaveLength(2);
  });

  it("leaves different descriptions, and empty ones, alone", () => {
    expect(collapseDuplicateCards([card("market_twin"), card("market_twin_us", "Market Twin US", "Other")])).toHaveLength(2);
    expect(collapseDuplicateCards([card("a", "Same", ""), card("b", "Same", "")])).toHaveLength(2);
  });
});
