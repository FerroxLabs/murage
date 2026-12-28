// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { URL as NodeURL } from "node:url";
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { mount, cleanup, installDOMHarness } from "../testing/dom-harness";
import { describe, expect, it, vi } from "vitest";
import { APP_VERSION, WHATS_NEW_BY_VERSION, changelogUrl, recordWhatsNewSeen, shouldOpenWhatsNew, whatsNewPage, whatsNewTarget } from "./whats-new";
import { SidebarYouMenuPanel } from "@/components/SidebarYouMenuPanel";
import { WHATS_NEW_PAGES, whatsNewCards, whatsNewContent } from "@/components/whats-new-pages";

const pkg = JSON.parse(readFileSync(new NodeURL("../../package.json", import.meta.url), "utf8")) as { version: string };
const sidebar = readFileSync(new NodeURL("../components/Sidebar.tsx", import.meta.url), "utf8");

describe("what's new pages", () => {
  // The release gate (ci/gate-tests.txt): every release ships its own page.
  it("has a page of its own, with its own words, for the version being built", () => {
    expect(APP_VERSION).toBe(pkg.version);
    expect(whatsNewPage(pkg.version), `give "${pkg.version}" a page in WHATS_NEW_BY_VERSION (src/lib/whats-new.ts); "none" is not allowed for a release`).not.toBeNull();
    const page = whatsNewContent(pkg.version);
    expect(page, `write "${pkg.version}"'s page in WHATS_NEW_PAGES (src/components/whats-new-pages.ts): a hero, and 1-6 tiles or a list`).not.toBeNull();
    expect(page!.hero.title.trim()).not.toBe("");
    // its own words: no other version's page stands in for it
    for (const [version, other] of Object.entries(WHATS_NEW_PAGES)) {
      if (version !== pkg.version) expect(other.hero, `${pkg.version} reuses ${version}'s hero`).not.toBe(page!.hero);
    }
  });

  // MAIN-RULING :18161 (3): 1.0.26's page covers 1.0.20 to 1.0.26. 1.0.26's own lines come from release-notes/1.0.26.md
  // at the release cut (owner: the 1.0.26 release-cut lane); this fails the cut until they are on the page.
  it.runIf(pkg.version === "1.0.26")("names 1.0.26's own changes on the 1.0.26 page", () => {
    expect(WHATS_NEW_PAGES["1.0.26"]!.more.filter((line) => line.startsWith("1.0.26: ")).length, "add 1.0.26's lines, from release-notes/1.0.26.md, to WHATS_NEW_MORE_1026").toBeGreaterThan(0);
  });

  // SEAN-RULED :25751 (on :25611): the 1.0.26 notes carry exactly this line, byte for byte, for the boot sweep of 51c304127b
  // (env-path.ts; W3b secrets-parent-port.e2e.test.ts). The update card, the site changelog and the What's new page all say it.
  it("tells 1.0.26's readers that an earlier version's saved shell environment loses its provider keys, in Sean's words", () => {
    const line = "Removes provider keys that an earlier version could leave in its saved copy of your shell environment.";
    const notes = readFileSync(new NodeURL("../../release-notes/1.0.26.md", import.meta.url), "utf8").split("\n");
    const site = readFileSync(new NodeURL("../../apps/docs/content/docs/changelog/v1-0-26.mdx", import.meta.url), "utf8").split("\n");
    expect({ notes: notes.includes(`- ${line}`), site: site.includes(`- ${line}`), page: WHATS_NEW_PAGES["1.0.26"]!.more.includes(`1.0.26: ${line}`) })
      .toEqual({ notes: true, site: true, page: true });
  });

  it("knows the same versions in both tables, and nothing stands in for a missing one", () => {
    const pages = Object.entries(WHATS_NEW_BY_VERSION).filter(([, entry]) => entry.kind === "page").map(([version]) => version).sort();
    expect(Object.keys(WHATS_NEW_PAGES).sort()).toEqual(pages);
    expect(whatsNewContent("1.0.7")).toBeNull();
    expect(whatsNewContent("0.0.1")).toBeNull();
    expect(whatsNewContent(undefined)).toBeNull();
    expect(whatsNewContent("constructor")).toBeNull();
  });

  it("gives every page a hero and at most six tiles, and every card it lists has something on it", () => {
    for (const [version, page] of Object.entries(WHATS_NEW_PAGES)) {
      expect(page.tiles.length, version).toBeLessThanOrEqual(6);
      expect(whatsNewCards(page)[0], version).toBe("hero");
      expect(new Set(page.tiles.map((tile) => tile.action)).size, version).toBe(page.tiles.length);
    }
    expect(whatsNewCards(WHATS_NEW_PAGES["1.0.14"]!)).toEqual(["hero", "more"]);
    expect(whatsNewCards(WHATS_NEW_PAGES["1.0.15"]!)).toEqual(["hero", "highlights", "more"]);
  });

  it("links every page to its own release notes", () => {
    for (const [version, entry] of Object.entries(WHATS_NEW_BY_VERSION)) {
      if (entry.kind === "page") expect(entry.releaseNotesUrl).toBe(`https://github.com/FerroxLabs/murage-releases/releases/tag/v${version}`);
    }
    expect(whatsNewPage("0.0.1")).toBeNull();
  });

  it("has a page for 0.1.60", () => {
    expect(whatsNewPage("0.1.60")).toEqual({ kind: "page", releaseNotesUrl: "https://github.com/FerroxLabs/murage-releases/releases/tag/v0.1.60" });
  });

  it("has a page for 0.1.61", () => {
    expect(whatsNewPage("0.1.61")).toEqual({ kind: "page", releaseNotesUrl: "https://github.com/FerroxLabs/murage-releases/releases/tag/v0.1.61" });
  });

  it("has a page for 1.0.6", () => {
    expect(whatsNewPage("1.0.6")).toEqual({ kind: "page", releaseNotesUrl: "https://github.com/FerroxLabs/murage-releases/releases/tag/v1.0.6" });
  });

  it("has a page for 1.0.2", () => {
    expect(whatsNewPage("1.0.2")).toEqual({ kind: "page", releaseNotesUrl: "https://github.com/FerroxLabs/murage-releases/releases/tag/v1.0.2" });
  });
});

describe("what the menu item opens", () => {
  it("opens the version's own page when it has one", () => {
    expect(whatsNewTarget("0.1.61")).toEqual({ kind: "page", version: "0.1.61", releaseNotesUrl: "https://github.com/FerroxLabs/murage-releases/releases/tag/v0.1.61" });
    expect(whatsNewTarget("1.0.2")).toMatchObject({ kind: "page", version: "1.0.2" });
  });

  it("opens the newest page of the same major line for a version with none", () => {
    expect(whatsNewTarget("1.0.3")).toMatchObject({ kind: "page", version: "1.0.2" });
    expect(whatsNewTarget("1.0.5")).toMatchObject({ kind: "page", version: "1.0.2" });
    expect(whatsNewTarget("1.0.7")).toMatchObject({ kind: "page", version: "1.0.6" });
    expect(whatsNewTarget("1.0.13")).toMatchObject({ kind: "page", version: "1.0.6" });
    // MAIN RULING: a later minor resolves to the newest page on its major line, now 1.0.28.
    expect(whatsNewTarget("1.1.0")).toMatchObject({ kind: "page", version: "1.0.28" });
    expect(whatsNewTarget("1.0.25")).toMatchObject({ kind: "page", version: "1.0.19" });
    expect(whatsNewTarget("0.1.62")).toMatchObject({ kind: "page", version: "0.1.61" });
  });

  it("opens the docs release notes when the major line has no page yet", () => {
    expect(whatsNewTarget("1.0.1")).toEqual({ kind: "notes", url: "https://docs.murage.ai/docs/changelog/v1-0-1" });
    expect(whatsNewTarget("2.0.0")).toEqual({ kind: "notes", url: "https://docs.murage.ai/docs/changelog/v2-0-0" });
    expect(changelogUrl("1.0.2")).toBe("https://docs.murage.ai/docs/changelog/v1-0-2");
  });

  // A page written ahead for the next version waits for its changelog, which the release cut adds.
  it("points at a changelog page that exists in the docs, for every version up to this one", () => {
    const notNewer = (v: string) => { const a = v.split(".").map(Number), b = pkg.version.split(".").map(Number); for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i]! < b[i]!; return true; };
    for (const version of Object.keys(WHATS_NEW_BY_VERSION).filter((v) => v.startsWith("1.") && notNewer(v))) {
      const slug = changelogUrl(version).split("/").pop()!;
      expect(() => readFileSync(new NodeURL(`../../apps/docs/content/docs/changelog/${slug}.mdx`, import.meta.url)), slug).not.toThrow();
    }
  });

  it("is in the menu and in Settings for every desktop version, none included", () => {
    expect(sidebar).toContain("...(whatsNew.available ? [{ key: \"whats-new\"");
    const hook = readFileSync(new NodeURL("./whats-new.ts", import.meta.url), "utf8");
    expect(hook).toContain("available: desktop === true }");
    expect(hook).not.toMatch(/available: [^}]*whatsNewPage/);
    const settings = readFileSync(new NodeURL("../components/settings/pages/about-rows.tsx", import.meta.url), "utf8");
    const row = settings.slice(settings.indexOf("export function WhatsNewRow()"), settings.indexOf("export function SourceCodeRow()"));
    expect(row).toContain("openWhatsNew();");
    expect(row).toContain("href={changelogUrl()}");
    expect(row).not.toContain("if (desktop !== true) return null;");
  });
});

describe("when the page opens by itself", () => {
  it("asks the server only on the desktop and only for a version with a page", async () => {
    const request = vi.fn(async () => ({ version: "0.1.59", show: true }));
    expect(await shouldOpenWhatsNew(false, request, "0.1.59")).toBe(false);
    expect(await shouldOpenWhatsNew(undefined, request, "0.1.59")).toBe(false);
    expect(await shouldOpenWhatsNew(true, request, "0.0.1")).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(await shouldOpenWhatsNew(true, request, "0.1.59")).toBe(true);
    expect(request).toHaveBeenCalledWith("/api/whats-new?version=0.1.59");
  });

  it("never opens by itself for a version with no page, though the menu item is there", async () => {
    const request = vi.fn(async () => ({ show: true }));
    expect(await shouldOpenWhatsNew(true, request, "1.0.1")).toBe(false);
    expect(await shouldOpenWhatsNew(true, request, "1.0.3")).toBe(false);
    await recordWhatsNewSeen(true, request, "1.0.1");
    expect(request).not.toHaveBeenCalled();
  });

  it("stays shut when the server says seen, or cannot answer", async () => {
    expect(await shouldOpenWhatsNew(true, async () => ({ version: "0.1.59", show: false }), "0.1.59")).toBe(false);
    expect(await shouldOpenWhatsNew(true, async () => { throw new Error("offline"); }, "0.1.59")).toBe(false);
    expect(await shouldOpenWhatsNew(true, async () => null, "0.1.59")).toBe(false);
  });

  it("records the version as seen when the page closes", async () => {
    const request = vi.fn(async () => ({}));
    await recordWhatsNewSeen(true, request, "0.1.59");
    expect(request).toHaveBeenCalledWith("/api/whats-new/seen", { method: "POST", body: JSON.stringify({ version: "0.1.59" }) });
    await recordWhatsNewSeen(false, request, "0.1.59");
    expect(request).toHaveBeenCalledTimes(1);
    await expect(recordWhatsNewSeen(true, async () => { throw new Error("offline"); }, "0.1.59")).resolves.toBeUndefined();
  });
});

describe("reopening from the You menu", () => {
  it("offers What's new in the You menu and reopens the page from it", () => {
    expect(sidebar).toContain(`{ key: "whats-new", label: t("settings.about.whatsNewTitle"), icon: <Megaphone size={17} />, onSelect: whatsNew.reopen }`);
    expect(sidebar).toContain("const whatsNew = useWhatsNew(desktop, api);");
    expect(sidebar).toContain(`<WhatsNewHost.Component whatsNew={whatsNew} onNavigate={onNavigate} />`);
    const onSelect = vi.fn();
    const restore = installDOMHarness();
    try {
      const opener = document.createElement("button");
      const items = [{ key: "whats-new", label: "What's new", icon: null, onSelect }];
      const { container } = mount(createElement(SidebarYouMenuPanel, { items, name: "Alex", opener }));
      const item = (label: string) => [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(row => row.textContent === label)!;
      act(() => item("More").click());
      act(() => item("What's new").click());
      expect(onSelect).toHaveBeenCalledOnce();
    } finally {
      cleanup();
      restore();
    }
  });
});
