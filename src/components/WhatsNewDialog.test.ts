// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync, readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { resolveSettingsSection } from "@/lib/settings-pages";

const frames: FrameRequestCallback[] = [];
const elements = new Map<string, unknown>();
Object.assign(globalThis, {
  window: Object.assign((globalThis as { window?: object }).window ?? {}, { dispatchEvent: vi.fn(), addEventListener: () => {}, removeEventListener: () => {} }),
  requestAnimationFrame: (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; },
  document: { getElementById: (id: string) => elements.get(id) ?? null },
});
// Only an HTMLElement setting is scrolled to and focused.
class FakeElement {
  focused = false; scrolled: unknown = null; clicked = 0;
  scrollIntoView(options: unknown) { this.scrolled = options; }
  focus() { this.focused = true; }
  click() { this.clicked += 1; }
}
Object.assign(globalThis, { HTMLElement: FakeElement });
const { WhatsNewCard, WhatsNewDialog, whatsNewCardCount, whatsNewContent, WHATS_NEW_ART, WHATS_NEW_PAGES, WHATS_NEW_TILES, WHATS_NEW_MORE, WHATS_NEW_TILES_102, WHATS_NEW_MORE_102, WHATS_NEW_TILES_106, WHATS_NEW_MORE_106, WHATS_NEW_MORE_1014, WHATS_NEW_TILES_1015, WHATS_NEW_MORE_1015, WHATS_NEW_MORE_1016, WHATS_NEW_MORE_1017, WHATS_NEW_MORE_1018, whatsNewArrowStep } = await import("./WhatsNewDialog");
const { runWhatsNewAction, openOutside, CHROME_STORE_OPEN_FAILED } = await import("./WhatsNewHost");
const { APP_VERSION, whatsNewPage, whatsNewTarget } = await import("@/lib/whats-new");

const source = readFileSync(new URL("./WhatsNewDialog.tsx", import.meta.url), "utf8");
const render = (index: number) => renderToStaticMarkup(createElement(WhatsNewCard, {
  index, version: "0.1.61", releaseNotesUrl: "https://github.com/FerroxLabs/murage-releases/releases/tag/v0.1.61",
  onNext: () => {}, onClose: () => {}, onAction: () => {},
}));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ");

describe("what's new cards", () => {
  it("renders the three approved cards in order", () => {
    expect(whatsNewCardCount("0.1.61")).toBe(3);
    const hero = text(render(0));
    expect(hero).toContain("NEW IN MURAGE 0.1.61");
    expect(hero).toContain("Your team, in step.");
    expect(hero).toContain("Every bot in a room sees what its teammates said, on every engine. Images get saved looks and reference packs, and long work runs until it is done.");
    expect(render(0)).toContain('alt="A constellation of orange orbs of light, each joined to every other by fine threads"');
    expect(text(render(1))).toContain("AND THERE'S MORE");
    expect(text(render(1))).toContain("Made for bigger work");
    expect(text(render(2))).toContain("AND A LOT MORE");
    expect(text(render(2))).toContain("Plus a long list of small wins");
  });

  it("carries the six approved tiles, in order, with their bodies, dots and pictures", () => {
    expect(WHATS_NEW_TILES.map((tile) => [tile.action, tile.dot, tile.title, tile.body, tile.alt])).toEqual([
      ["rooms", "bg-[var(--wn-accent)]", "Rooms that work as one", "Every bot in a room sees what its teammates said, and bots on Fuigo can ask and hand off to teammates again.", "Three glowing orange glass pebbles sharing one pool of light"],
      ["blocks", "bg-[var(--wn-dot-gold)]", "Saved prompt blocks", "Save a character or a brand look as a named block, and every change keeps its own version.", "A stack of gold glass slabs with one slid forward"],
      ["packs", "bg-[var(--wn-dot-violet)]", "Reference packs", "Keep up to 16 reference images as a named pack and use them again whenever you need them.", "A fan of blank violet glass panes"],
      ["shapes", "bg-[var(--wn-dot-blue)]", "Any shape, any size", "Portrait, landscape or exact pixels, several at once, PNG, JPEG or WebP, a seed or a clear background, where the model allows.", "Four blue frames of light in different proportions"],
      ["gemini", "bg-[var(--wn-dot-mint)]", "Gemini for chat and images", "Add your Google Gemini key once and bots can chat on Gemini and make images with it.", "Two mint spheres joined by a looping ribbon of light"],
      ["longwork", "bg-[var(--wn-ink)]", "Work runs to the end", "No fixed clocks: a working turn or a long command stops only when it goes quiet or you press Stop.", "One unbroken line of white light crossing a dark plain"],
    ]);
    const html = text(render(1));
    for (const tile of WHATS_NEW_TILES) { expect(html).toContain(tile.title); expect(html).toContain(tile.body); }
    for (const name of ["team-hero", "tile-rooms", "tile-blocks", "tile-packs", "tile-shapes", "tile-gemini", "tile-longwork"]) expect(source).toContain(`@/assets/whats-new/${name}.webp`);
  });

  it("lists the small wins", () => {
    expect(WHATS_NEW_MORE).toEqual([
      "Your recovery key stays out of cloud-synced folders",
      "A one-time Move for a recovery key that already syncs",
      "Translations load when you pick them, so Murage opens faster",
      "The first 10 images in a message go through, with a note for the rest",
      "Withheld replies stay withheld, in memory and handoffs too",
      "Each teammate gets its turn right after its own reply",
      "Room replies stop only after 20 quiet minutes",
      "Long image renders are followed to the end",
      "See each image model's limits and when it last worked",
      "Every saved image-capable key shows in Image generation",
      "Slow models on MiniMax, xAI and OpenAI-compatible engines get time to answer",
      "Tool names match the engine each bot runs on",
    ]);
    const html = text(render(2));
    for (const line of WHATS_NEW_MORE) expect(html).toContain(line);
  });

  it("carries each card's buttons, as in the mockups", () => {
    // Pager dots are buttons too (three, no text), and come last.
    const buttons = (html: string) => [...html.matchAll(/<button(?![^>]*data-whats-new-dot)[^>]*>([\s\S]*?)<\/button>/g)].map(([, inner]) => text(inner).trim());
    expect(buttons(render(0))).toEqual(["Close", "Next", "Open Teams"]);
    const highlights = buttons(render(1));
    expect(highlights.slice(-3)).toEqual(["Back", "Next", "Got it"]);
    expect(highlights.length).toBe(9);
    expect(buttons(render(2))).toEqual(["Back", "Let's go"]);
    expect(render(2)).toMatch(/<a href="https:\/\/github.com\/FerroxLabs\/murage-releases\/releases\/tag\/v0.1.61" target="_blank" rel="noopener noreferrer"[^>]*>Read the full release notes<\/a>/);
  });

  it("names every card, labels the close and the pager, and gives every image text", () => {
    for (let index = 0; index < 3; index += 1) {
      const html = render(index);
      expect(html).toContain(`aria-labelledby="whats-new-title-${index + 1}"`);
      expect(html).toContain(`id="whats-new-title-${index + 1}"`);
      expect(html).toContain(`aria-label="Card ${index + 1} of 3"`);
      for (const [, alt] of html.matchAll(/<img[^>]*?alt="([^"]*)"/g)) expect(alt.length).toBeGreaterThan(10);
      expect(html.match(/<img/g)?.length ?? 0).toBe(index === 1 ? 6 : index === 2 ? 0 : 1);
    }
    expect(render(0)).toContain('aria-label="Close"');
  });

  it("keeps every target at least 44px", () => {
    for (let index = 0; index < 3; index += 1) {
      const html = render(index);
      for (const [tag] of html.matchAll(/<(button|a)\b[^>]*>/g)) {
        const tile = tag.includes("data-whats-new-tile");
        expect(tile || /min-h-11|size-11/.test(tag), tag).toBe(true);
      }
    }
  });

  it("shows the six highlights as buttons", () => {
    const html = render(1);
    for (const action of ["rooms", "blocks", "packs", "shapes", "gemini", "longwork"]) expect(html).toContain(`data-whats-new-tile="${action}"`);
    expect(text(html)).toContain("Click any card to try it");
  });

  it("follows the house copy rules and loads no fonts from the network", () => {
    const copy = [0, 1, 2].map((index) => text(render(index))).join(" ");
    expect(copy).not.toMatch(/[—–]/);
    expect(copy).not.toMatch(/\bsaf(e|ely|ety)\b/i);
    expect(copy).not.toMatch(/composio|price|pricing|cost|cheap|free\b|\$\d/i);
    expect(source).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
    expect(readFileSync(new URL("../styles.css", import.meta.url), "utf8")).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
  });

  it("closes on Escape through the dialog's cancel, and respects reduced motion", () => {
    expect(source).toContain("onCancel={(event) => { event.preventDefault(); onClose(); }}");
    expect(source).toContain("native.show()");
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.whats-new-card \{ animation: none; \}/);
  });
});

describe("where the shortcuts go", () => {
  const run = (action: Parameters<typeof runWhatsNewAction>[0]) => {
    const dispatch = vi.fn();
    const went = runWhatsNewAction(action, dispatch);
    return { dispatch, went };
  };

  it("opens the Team map for Open Teams and Rooms that work as one", () => {
    for (const action of ["teams", "rooms"] as const) {
      const { dispatch, went } = run(action);
      expect(went, action).toBe(true);
      expect(dispatch.mock.calls, action).toEqual([[{ type: "showTeamMap" }]]);
    }
  });

  it("opens Settings > Images, in view, for shapes", () => {
    frames.length = 0;
    elements.clear();
    const { dispatch, went } = run("shapes");
    expect(went).toBe(true);
    expect(dispatch.mock.calls).toEqual([[{ type: "toggleAppSettings", open: true, section: "images" }]]);
    // not rendered yet: it waits a frame
    const heading = new FakeElement();
    elements.set("image-settings-heading", heading);
    while (frames.length) frames.shift()!(0);
    expect(heading.scrolled).toEqual({ block: "start" });
  });

  it("opens the Images Library tab for saved blocks and reference packs", () => {
    for (const action of ["blocks", "packs"] as const) {
      frames.length = 0;
      elements.clear();
      const { dispatch, went } = run(action);
      expect(went, action).toBe(true);
      expect(dispatch.mock.calls, action).toEqual([[{ type: "toggleAppSettings", open: true, section: "images" }]]);
      const tab = new FakeElement();
      elements.set("images-tab-library", tab);
      while (frames.length) frames.shift()!(0);
      expect(tab.clicked, action).toBe(1);
      expect(tab.focused, action).toBe(true);
    }
  });

  it("opens the API key field for Gemini", () => {
    expect(run("gemini").dispatch.mock.calls).toEqual([[{ type: "toggleAppSettings", open: true, section: "providers", anchor: "paste-any-keys" }]]);
  });

  it("opens Bot defaults at the no activity limit for Work runs to the end, by anchor so the page's Advanced opens first", () => {
    const { dispatch, went } = run("longwork");
    expect(went).toBe(true);
    expect(dispatch.mock.calls).toEqual([[{ type: "toggleAppSettings", open: true, section: "botDefaults", anchor: "room-turn-timeout" }]]);
  });

  it("gives up quietly when the setting never renders", () => {
    frames.length = 0;
    elements.clear();
    expect(run("shapes").went).toBe(true);
    let spins = 0;
    while (frames.length && spins < 100) { frames.shift()!(0); spins += 1; }
    expect(frames.length).toBe(0);
    expect(spins).toBe(60);
  });

  it("goes to the targets the settings really render", () => {
    expect(readFileSync(new URL("./settings/pages/SearchImagesDictationPage.tsx", import.meta.url), "utf8")).toContain('card("images", "image-settings-heading"');
    expect(readFileSync(new URL("./RoomTurnTimeoutSettings.tsx", import.meta.url), "utf8")).toContain('id="room-turn-timeout-input"');
    const tools = readFileSync(new URL("./ToolsSettings.tsx", import.meta.url), "utf8");
    expect(tools).toContain("id={`images-tab-${id}`}");
    expect(readFileSync(new URL("./settings/page-registry.tsx", import.meta.url), "utf8")).toContain('tools: () => import("./pages/ToolsPage")');
    expect(readFileSync(new URL("./settings/pages/ToolsPage.tsx", import.meta.url), "utf8")).toMatch(/<SearchImagesDictationPage /);
    for (const [old, anchor] of [["webSearch", "search-settings-heading"], ["images", "image-settings-heading"], ["voice", "voice-settings-heading"]] as const) expect(resolveSettingsSection(old)).toMatchObject({ section: "tools", anchor });
    expect(readFileSync(new URL("./settings/pages/SearchImagesDictationPage.tsx", import.meta.url), "utf8")).toMatch(/<ImagesSettings \/>/);
    expect(tools).toMatch(/function ImagesSettings\(\)[\s\S]*?<ImageSettings showLibrary=\{false\} \/>/);
    expect(readFileSync(new URL("./settings/pages/BotDefaultsPage.tsx", import.meta.url), "utf8")).toMatch(/<RoomTurnTimeoutSettings \/>/);
  });

  it("loads the dialog, art included, only when the page opens", () => {
    const host = readFileSync(new URL("./WhatsNewHost.tsx", import.meta.url), "utf8");
    expect(host).toContain('retryableLazy(() => import("./WhatsNewDialog")');
    expect(host).toContain('import type { WhatsNewAction } from "./WhatsNewDialog";');
    expect(host).not.toMatch(/^import \{[^}]*\} from "\.\/WhatsNewDialog";/m);
    expect(host).toContain('if (target.kind !== "page" || !whatsNew.open) return null;');
  });

  it("can go back from every card after the first, and every dot goes to its card (D11)", () => {
    // Card 3 had no way back: its dots were a picture and the arrow keys did nothing.
    const calls: string[] = [];
    const card = (index: number) => WhatsNewCard({
      index, version: "0.1.61", releaseNotesUrl: "https://example.invalid", onNext: () => calls.push("next"), onClose: () => calls.push("close"), onAction: () => {},
      onBack: () => calls.push("back"), onGo: (target: number) => calls.push(`go ${target}`),
    });
    const find = (node: unknown, match: (props: Record<string, unknown>) => boolean, found: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
      if (Array.isArray(node)) { for (const child of node) find(child, match, found); return found; }
      if (!node || typeof node !== "object") return found;
      const element = node as { type?: unknown; props?: Record<string, unknown> };
      if (typeof element.type === "function") return find((element.type as (props: unknown) => unknown)(element.props), match, found);
      if (element.props) { if (match(element.props)) found.push(element.props); find(element.props.children, match, found); }
      return found;
    };
    for (let index = 0; index < 3; index += 1) {
      const dots = find(card(index), (props) => props["data-whats-new-dot"] !== undefined);
      expect(dots.map((dot) => dot["aria-label"])).toEqual(["Card 1", "Card 2", "Card 3"]);
      expect(dots.map((dot) => dot["aria-current"])).toEqual([0, 1, 2].map((dot) => (dot === index ? "step" : undefined)));
      calls.length = 0;
      for (const dot of dots) (dot.onClick as () => void)();
      expect(calls).toEqual(["go 0", "go 1", "go 2"]);
      const back = find(card(index), (props) => props.children === "Back");
      expect(back.length, `card ${index + 1}`).toBe(index === 0 ? 0 : 1);
      if (back[0]) { calls.length = 0; (back[0].onClick as () => void)(); expect(calls).toEqual(["back"]); }
    }
  });

  it("pages with the arrow keys on every card", () => {
    expect(whatsNewArrowStep("ArrowRight")).toBe(1);
    expect(whatsNewArrowStep("ArrowLeft")).toBe(-1);
    expect(whatsNewArrowStep("Tab")).toBe(0);
    // The dialog applies the step with a clamp, the same on every card.
    expect(source).toMatch(/const step = whatsNewArrowStep\(event\.key\);\s*if \(step !== 0\) \{ event\.preventDefault\(\); go\(index \+ step\); return; \}/);
    expect(source).toContain("setIndex(Math.max(0, Math.min(target, count - 1)))");
  });
});


describe("the 1.0.2 page", () => {
  const render102 = (index: number) => renderToStaticMarkup(createElement(WhatsNewCard, {
    index, version: "1.0.2", releaseNotesUrl: "https://github.com/FerroxLabs/murage-releases/releases/tag/v1.0.2",
    onNext: () => {}, onClose: () => {}, onAction: () => {},
  }));

  it("has its own hero, six tiles and list, and leaves 0.1.61's alone", () => {
    expect(text(render102(0))).toContain("Bots that remember what matters");
    expect(text(render102(0))).toContain("Open Memory");
    expect(text(render102(0))).not.toContain("Your team, in step.");
    expect(WHATS_NEW_TILES_102.map((tile) => tile.action)).toEqual(["routing", "library", "engines", "chrome", "speed", "desktops"]);
    const html = text(render102(1));
    for (const tile of WHATS_NEW_TILES_102) { expect(html).toContain(tile.title); expect(html).toContain(tile.body); }
    expect(render102(1).match(/<img/g)?.length).toBe(6);
    const more = text(render102(2));
    for (const line of WHATS_NEW_MORE_102) expect(more).toContain(line);
    // the 0.1.61 page is what every call without 1.0.2 shows
    expect(text(render(0))).toContain("Your team, in step.");
    expect(text(render(1))).toContain("Rooms that work as one");
    expect(whatsNewContent("0.1.61")!.hero.title).toBe("Your team, in step.");
    expect(whatsNewContent("1.0.2")!.hero.title).toBe("Bots that remember what matters");
  });

  it("follows the house copy rules and makes no speed claim beyond the changelog", () => {
    const copy = [0, 1, 2].map((index) => text(render102(index))).join(" ");
    expect(copy).not.toMatch(/[—–]/);
    expect(copy).not.toMatch(/\bsaf(e|ely|ety)\b/i);
    expect(copy).not.toMatch(/composio|price|pricing|cost|cheap|free\b|\$\d/i);
    expect(copy).not.toMatch(/\d+x\b|\bmilliseconds?\b|\bfaster than\b|\binstant/i);
    expect(copy).not.toMatch(/\b(broke|broken|used to|no longer|fixed|bug)\b/i);
  });

  it("keeps every 1.0.2 tile and button a 44px target", () => {
    for (let index = 0; index < 3; index += 1) {
      for (const [tag] of render102(index).matchAll(/<(button|a)\b[^>]*>/g)) expect(tag.includes("data-whats-new-tile") || /min-h-11|size-11/.test(tag), tag).toBe(true);
    }
  });

  it("sends every shortcut somewhere in the app", () => {
    const go = (action: Parameters<typeof runWhatsNewAction>[0]) => { const dispatch = vi.fn(); frames.length = 0; elements.clear(); return { went: runWhatsNewAction(action, dispatch), calls: dispatch.mock.calls }; };
    expect(go("memory")).toEqual({ went: true, calls: [[{ type: "toggleAppSettings", open: true, section: "memory" }]] });
    expect(go("speed")).toEqual({ went: true, calls: [[{ type: "toggleAppSettings", open: true, section: "memory" }]] });
    expect(go("engines")).toEqual({ went: true, calls: [[{ type: "toggleAppSettings", open: true, section: "engines" }]] });
    // Murage for Chrome: its Chrome Web Store page, outside the app, where it is added.
    const opened: string[] = [];
    const store = vi.fn();
    expect(runWhatsNewAction("chrome", store, (url) => opened.push(url))).toBe(false);
    expect(store).not.toHaveBeenCalled();
    expect(opened).toEqual(["https://chromewebstore.google.com/detail/gpilijlcanhphjaoogelbghhbhhminol"]);
    const desktops = go("desktops");
    expect(desktops.calls).toEqual([[{ type: "toggleAppSettings", open: true, section: "computer" }]]);
    const limit = new FakeElement();
    elements.set("local-vm-max-instances", limit);
    while (frames.length) frames.shift()!(0);
    expect(limit.scrolled).toEqual({ block: "start" });
    expect(go("library")).toEqual({ went: true, calls: [[{ type: "showTeamLibrary", view: "teams" }]] });
    const routing = go("routing");
    expect(routing.calls).toEqual([[{ type: "toggleAppSettings", open: true, section: "botDefaults", anchor: "room-routing-label" }]]);
  });
});


describe("the 1.0.6 page", () => {
  const render106 = (index: number) => renderToStaticMarkup(createElement(WhatsNewCard, {
    index, version: "1.0.6", releaseNotesUrl: "https://github.com/FerroxLabs/murage-releases/releases/tag/v1.0.6",
    onNext: () => {}, onClose: () => {}, onAction: () => {},
  }));
  const buttons = (html: string) => [...html.matchAll(/<button(?![^>]*data-whats-new-dot)[^>]*>([\s\S]*?)<\/button>/g)].map(([, inner]) => text(inner).trim());

  it("leads with Murage for Chrome in the Chrome Web Store", () => {
    const hero = text(render106(0));
    expect(hero).toContain("New in Murage");
    expect(hero).toContain("Murage for Chrome is here");
    expect(hero).toContain("Add it from the Chrome Web Store and your bot works beside you in your own browser, on the sites you choose.");
    expect(buttons(render106(0))).toEqual(["Close", "Next", "Open Chrome Web Store"]);
    expect(render106(0)).toContain('alt="Two matching gold glass rings, one set inside the other"');
    expect(render106(0)).toMatch(/<img[^>]*class="block h-full w-full object-contain object-right"/);
    expect(whatsNewContent("1.0.6")!.hero.title).toBe("Murage for Chrome is here");
  });

  it("has six tiles from the 1.0.6 changelog, each on art already in the app", () => {
    expect(WHATS_NEW_TILES_106.map((tile) => [tile.action, tile.title, tile.body])).toEqual([
      ["allChats", "Every chat in one list", "Find any conversation in one searchable list, opened from a wider chat pop-up."],
      ["draftOnly", "Bots that draft, you send", "A draft-only bot prepares replies for you to review and send, on every engine and channel. Ticket Triage in the library works this way."],
      ["venues", "Bots know where they belong", "Each bot knows which projects and groups it is part of."],
      ["ownWords", "Memories in your own words", "What your bots learn from you is anchored to what you said, and Forget clears it the moment you click."],
      ["fuigo", "Fuigo starts fast on Windows", "Fuigo starts quickly and steadily on Windows, however Murage was installed."],
      ["backups", "Backups that cover it all", "Every backup includes every folder Murage keeps."],
    ]);
    const html = render106(1);
    for (const tile of WHATS_NEW_TILES_106) { expect(text(html)).toContain(tile.title); expect(text(html)).toContain(tile.body); expect(html).toContain(`data-whats-new-tile="${tile.action}"`); }
    expect(html.match(/<img/g)?.length).toBe(6);
    // the same pictures as the earlier pages, each with the words that describe it there
    const earlier = new Map([...WHATS_NEW_TILES, ...WHATS_NEW_TILES_102].map((tile) => [tile.art, tile.alt]));
    for (const tile of WHATS_NEW_TILES_106) expect(earlier.get(tile.art), tile.action).toBe(tile.alt);
    expect(readdirSync(new URL("../assets/whats-new/", import.meta.url)).sort()).toEqual([
      "memory-hero.webp", "team-hero.webp", "tile-blocks.webp", "tile-chrome.webp", "tile-desktops.webp", "tile-engines.webp", "tile-fuigo-start.webp", "tile-gemini.webp",
      "tile-labs.webp", "tile-longwork.webp", "tile-one-place.webp", "tile-packs.webp", "tile-rooms.webp", "tile-routing.webp", "tile-shapes.webp", "tile-speed.webp",
    ]);
  });

  it("lists the small wins and links its own release notes", () => {
    expect(WHATS_NEW_MORE_106).toHaveLength(12);
    const more = text(render106(2));
    for (const line of WHATS_NEW_MORE_106) expect(more).toContain(line);
    expect(render106(2)).toMatch(/<a href="https:\/\/github.com\/FerroxLabs\/murage-releases\/releases\/tag\/v1.0.6" target="_blank" rel="noopener noreferrer"[^>]*>Read the full release notes<\/a>/);
  });

  it("follows the house copy rules", () => {
    const copy = [0, 1, 2].map((index) => text(render106(index))).join(" ");
    expect(copy).not.toMatch(/[—–]/);
    expect(copy).not.toMatch(/\b(un)?saf(e|ely|ety)\b/i);
    expect(copy).not.toMatch(/composio|price|pricing|cost|cheap|free\b|\$\d/i);
    expect(copy).not.toMatch(/\d+x\b|\bmilliseconds?\b|\bfaster than\b|\binstant/i);
    expect(copy).not.toMatch(/\b(broke|broken|used to|no longer|fixed|bug|crash)/i);
  });

  it("keeps every 1.0.6 tile and button a 44px target", () => {
    for (let index = 0; index < 3; index += 1) {
      for (const [tag] of render106(index).matchAll(/<(button|a)\b[^>]*>/g)) expect(tag.includes("data-whats-new-tile") || /min-h-11|size-11/.test(tag), tag).toBe(true);
    }
  });

  it("tells the person when the Chrome Web Store page cannot open", async () => {
    const dispatch = vi.fn();
    const urls: string[] = [];
    openOutside("https://chromewebstore.google.com/detail/gpilijlcanhphjaoogelbghhbhhminol", dispatch, async (url, blocked) => { urls.push(url); throw new Error(blocked); });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(urls).toEqual(["https://chromewebstore.google.com/detail/gpilijlcanhphjaoogelbghhbhhminol"]);
    expect(dispatch.mock.calls).toEqual([[{ type: "error", message: CHROME_STORE_OPEN_FAILED }]]);
    expect(CHROME_STORE_OPEN_FAILED).not.toMatch(/[\u2014\u2013]|\bsaf(e|ely|ety)\b/i);
    const quiet = vi.fn();
    openOutside("https://chromewebstore.google.com/detail/gpilijlcanhphjaoogelbghhbhhminol", quiet, async () => {});
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(quiet).not.toHaveBeenCalled();
  });

  it("sends every shortcut somewhere real", () => {
    const go = (action: Parameters<typeof runWhatsNewAction>[0]) => { const dispatch = vi.fn(); const opened: string[] = []; return { went: runWhatsNewAction(action, dispatch, (url) => opened.push(url)), calls: dispatch.mock.calls, opened }; };
    expect(go("allChats")).toEqual({ went: true, calls: [[{ type: "showAllChats" }]], opened: [] });
    expect(go("draftOnly")).toEqual({ went: true, calls: [[{ type: "showTeamLibrary", view: "bots" }]], opened: [] });
    expect(go("venues")).toEqual({ went: true, calls: [[{ type: "showTeamMap" }]], opened: [] });
    expect(go("ownWords")).toEqual({ went: true, calls: [[{ type: "toggleAppSettings", open: true, section: "memory" }]], opened: [] });
    expect(go("fuigo")).toEqual({ went: true, calls: [[{ type: "toggleAppSettings", open: true, section: "engines" }]], opened: [] });
    expect(go("backups")).toEqual({ went: true, calls: [[{ type: "toggleAppSettings", open: true, section: "backups" }]], opened: [] });
    expect(go("chrome")).toEqual({ went: false, calls: [], opened: ["https://chromewebstore.google.com/detail/gpilijlcanhphjaoogelbghhbhhminol"] });
    // Ticket Triage is the draft-only bot the tile names, and a one-bot package shows on the Bots view
    const triage = JSON.parse(readFileSync(new URL("../../bot-library/builtins/ticket-triage.json", import.meta.url), "utf8")) as { package: { name: string; agents: Array<{ outbound?: string }> } };
    expect(triage.package.name).toBe("Ticket Triage");
    expect(triage.package.agents.map((agent) => agent.outbound)).toEqual(["draft-only"]);
  });

  it("leaves the 1.0.2 and 0.1.61 pages as they were", () => {
    expect(text(render(0))).toContain("Your team, in step.");
    // 1.0.5 has no page: nothing stands in for it
    expect(whatsNewContent("1.0.5")).toBeNull();
    expect(renderToStaticMarkup(createElement(WhatsNewCard, { index: 0, version: "1.0.5", releaseNotesUrl: "https://example.invalid", onNext: () => {}, onClose: () => {}, onAction: () => {} }))).toBe("");
    expect(WHATS_NEW_TILES_102.map((tile) => tile.action)).toEqual(["routing", "library", "engines", "chrome", "speed", "desktops"]);
  });
});


describe("one page per release, from 1.0.14 on", () => {
  const renderAt = (version: string, index: number) => renderToStaticMarkup(createElement(WhatsNewCard, {
    index, version, releaseNotesUrl: `https://github.com/FerroxLabs/murage-releases/releases/tag/v${version}`,
    onNext: () => {}, onClose: () => {}, onAction: () => {},
  }));
  const buttons = (html: string) => [...html.matchAll(/<button(?![^>]*data-whats-new-dot)[^>]*>([\s\S]*?)<\/button>/g)].map(([, inner]) => text(inner).trim());
  const allCopy = (version: string) => Array.from({ length: whatsNewCardCount(version) }, (_, index) => text(renderAt(version, index))).join(" ");

  it("labels each page with its own version", () => {
    for (const version of Object.keys(WHATS_NEW_PAGES)) expect(text(renderAt(version, 0)), version).toContain(version === "0.1.61" ? "NEW IN MURAGE 0.1.61" : `New in Murage ${version}`);
    expect(renderAt("1.0.15", 0)).toContain('data-whats-new-version="1.0.15"');
  });

  it("1.0.15 leads with Fuigo, then three tiles that each go somewhere, then its list", () => {
    expect(whatsNewCardCount("1.0.15")).toBe(3);
    const hero = text(renderAt("1.0.15", 0));
    expect(hero).toContain("New bots start on Fuigo");
    expect(buttons(renderAt("1.0.15", 0))).toEqual(["Close", "Next", "Open Engines"]);
    expect(WHATS_NEW_TILES_1015.map((tile) => [tile.action, tile.title])).toEqual([
      ["needsYou", "Answer in one place"],
      ["allChats", "All chats, easier to get around"],
      ["health", "Esc closes what's on top"],
    ]);
    const tiles = renderAt("1.0.15", 1);
    expect(text(tiles)).toContain("Less in your way");
    expect(tiles.match(/<img/g)?.length).toBe(3);
    expect(tiles).toContain("grid-cols-3 max-[820px]:grid-cols-2 max-sm:grid-cols-1");
    expect(buttons(tiles).slice(-3)).toEqual(["Back", "Next", "Got it"]);
    const more = text(renderAt("1.0.15", 2));
    for (const line of WHATS_NEW_MORE_1015) expect(more).toContain(line);
    expect(renderAt("1.0.15", 2)).toContain('href="https://github.com/FerroxLabs/murage-releases/releases/tag/v1.0.15"');
    // the hero and the first tile have their own 1.0.15 pictures; the other tiles use one already in the app, with the words it has on the earlier pages
    expect(WHATS_NEW_PAGES["1.0.15"]!.hero.art).toBe("tile-fuigo-start");
    expect(WHATS_NEW_TILES_1015[0]!.art).toBe("tile-one-place");
    const earlier = new Map([...WHATS_NEW_TILES, ...WHATS_NEW_TILES_102].map((tile) => [tile.art, tile.alt]));
    for (const tile of WHATS_NEW_TILES_1015.slice(1)) expect(earlier.get(tile.art), tile.action).toBe(tile.alt);
  });

  it("1.0.18 leads with Approve in one tap, then its list, on art already in the app", () => {
    expect(whatsNewCardCount("1.0.18")).toBe(2);
    expect(text(renderAt("1.0.18", 0))).toContain("Approve in one tap");
    expect(buttons(renderAt("1.0.18", 0))).toEqual(["Close", "Next", "Open Needs you"]);
    const more = renderAt("1.0.18", 1);
    expect(buttons(more)).toEqual(["Back", "Let's go"]);
    for (const line of WHATS_NEW_MORE_1018) expect(text(more)).toContain(line);
    expect(more).toContain('href="https://github.com/FerroxLabs/murage-releases/releases/tag/v1.0.18"');
    expect(renderAt("1.0.18", 2)).toBe("");
    const earlier = new Map([...WHATS_NEW_TILES, ...WHATS_NEW_TILES_102, ...WHATS_NEW_TILES_1015].map((tile) => [tile.art, tile.alt]));
    expect(earlier.get(WHATS_NEW_PAGES["1.0.18"]!.hero.art)).toBe(WHATS_NEW_PAGES["1.0.18"]!.hero.alt);
  });

  it("1.0.17 leads with Approve all, then its list, on art already in the app", () => {
    expect(whatsNewCardCount("1.0.17")).toBe(2);
    expect(text(renderAt("1.0.17", 0))).toContain("Approve all");
    expect(buttons(renderAt("1.0.17", 0))).toEqual(["Close", "Next", "Open Needs you"]);
    const more = renderAt("1.0.17", 1);
    expect(buttons(more)).toEqual(["Back", "Let's go"]);
    for (const line of WHATS_NEW_MORE_1017) expect(text(more)).toContain(line);
    expect(more).toContain('href="https://github.com/FerroxLabs/murage-releases/releases/tag/v1.0.17"');
    expect(renderAt("1.0.17", 2)).toBe("");
    const earlier = new Map([...WHATS_NEW_TILES, ...WHATS_NEW_TILES_102, ...WHATS_NEW_TILES_1015].map((tile) => [tile.art, tile.alt]));
    expect(earlier.get(WHATS_NEW_PAGES["1.0.17"]!.hero.art)).toBe(WHATS_NEW_PAGES["1.0.17"]!.hero.alt);
  });

  it("1.0.16 leads with Health, then its list, on art already in the app", () => {
    expect(whatsNewCardCount("1.0.16")).toBe(2);
    expect(text(renderAt("1.0.16", 0))).toContain("Health shows what to fix first");
    expect(buttons(renderAt("1.0.16", 0))).toEqual(["Close", "Next", "Open Health"]);
    const more = renderAt("1.0.16", 1);
    expect(buttons(more)).toEqual(["Back", "Let's go"]);
    for (const line of WHATS_NEW_MORE_1016) expect(text(more)).toContain(line);
    expect(more).toContain('href="https://github.com/FerroxLabs/murage-releases/releases/tag/v1.0.16"');
    expect(renderAt("1.0.16", 2)).toBe("");
    const earlier = new Map([...WHATS_NEW_TILES, ...WHATS_NEW_TILES_102, ...WHATS_NEW_TILES_1015].map((tile) => [tile.art, tile.alt]));
    expect(earlier.get(WHATS_NEW_PAGES["1.0.16"]!.hero.art)).toBe(WHATS_NEW_PAGES["1.0.16"]!.hero.alt);
  });

  it("1.0.14 has a hero and a list, and its last card is where it ends", () => {
    expect(whatsNewCardCount("1.0.14")).toBe(2);
    expect(text(renderAt("1.0.14", 0))).toContain("Sign in with one button");
    expect(text(renderAt("1.0.14", 0)).indexOf("Fuigo")).toBeLessThan(text(renderAt("1.0.14", 0)).indexOf("Settings"));
    const more = renderAt("1.0.14", 1);
    expect(more).toContain('data-whats-new-card="more"');
    expect(buttons(more)).toEqual(["Back", "Let's go"]);
    for (const line of WHATS_NEW_MORE_1014) expect(text(more)).toContain(line);
    expect(more).toContain('aria-label="Card 2 of 2"');
    expect(renderAt("1.0.14", 2)).toBe("");
  });

  it("a page of one card closes from the hero and links its notes, with no pager", () => {
    const one = { ...WHATS_NEW_PAGES["1.0.15"]!, tiles: [], more: [] };
    (WHATS_NEW_PAGES as Record<string, typeof one>)["9.9.9"] = one;
    try {
      expect(whatsNewCardCount("9.9.9")).toBe(1);
      const hero = renderAt("9.9.9", 0);
      expect(buttons(hero)).toEqual(["Close", "Got it", "Open Engines"]);
      expect(hero).toContain(">Read the full release notes</a>");
      expect(hero).not.toContain("data-whats-new-dot");
    } finally {
      delete (WHATS_NEW_PAGES as Record<string, unknown>)["9.9.9"];
    }
  });

  it("follows the house copy rules on every page", () => {
    for (const version of Object.keys(WHATS_NEW_PAGES)) {
      const copy = allCopy(version);
      expect(copy, version).not.toMatch(/[\u2014\u2013]/);
      expect(copy, version).not.toMatch(/\b(un)?saf(e|ely|ety)\b/i);
      expect(copy, version).not.toMatch(/\bfree\b/i);
    }
    for (const version of ["1.0.14", "1.0.15"]) expect(allCopy(version), version).not.toMatch(/\b(broke|broken|used to|no longer|fixed|bug|crash)/i);
  });

  it("keeps every 1.0.14 and 1.0.15 tile and button a 44px target", () => {
    for (const version of ["1.0.14", "1.0.15"]) {
      for (let index = 0; index < whatsNewCardCount(version); index += 1) {
        for (const [tag] of renderAt(version, index).matchAll(/<(button|a)\b[^>]*>/g)) expect(tag.includes("data-whats-new-tile") || /min-h-11|size-11/.test(tag), tag).toBe(true);
      }
    }
  });

  // MAIN ruling (F6): no in-app What's new page shipped since 1.0.19; 1.0.26's one page covers 1.0.20 to 1.0.26.
  // The same path WhatsNewHost takes: whatsNewTarget() picks the version, WhatsNewCard draws it.
  it("shows 1.0.26 its own page, covering every release since 1.0.19, from the menu and after the update", () => {
    const target = whatsNewTarget("1.0.26");
    if (target.kind !== "page") throw new Error("1.0.26 opens the release notes, not a page");
    const draw = (index: number) => renderToStaticMarkup(createElement(WhatsNewCard, { index, version: target.version, releaseNotesUrl: target.releaseNotesUrl, onNext: () => {}, onClose: () => {}, onAction: () => {} }));
    const hero = text(draw(0));
    expect(hero).toContain("New in Murage 1.0.26");
    // q1026-wnlayout (MAIN-RULING r168 F1): the hero is one big thing; the catch-up title heads the tiles card.
    expect(text(draw(1))).toContain("Highlights since 1.0.19");
  });

  // Each check on its own (soft), so every one is seen to fail where 1.0.26 has no page.
  // q1026-wnlayout (MAIN-RULING r168 F1): hero, six tiles, then the list card, whose full list is folded under a few lines.
  it("gives 1.0.26 a hero, tiles and a list naming every release from 1.0.20 to 1.0.25, linked to 1.0.26's notes", () => {
    const draw = (index: number) => renderToStaticMarkup(createElement(WhatsNewCard, { index, version: "1.0.26", releaseNotesUrl: whatsNewPage("1.0.26")?.releaseNotesUrl ?? "", onNext: () => {}, onClose: () => {}, onAction: () => {} }));
    expect.soft(whatsNewCardCount("1.0.26")).toBe(3);
    const list = text(draw(2));
    for (const release of ["1.0.20", "1.0.21", "1.0.22", "1.0.23", "1.0.24", "1.0.25"]) expect.soft(list.split(`${release}: `).length - 1, release).toBeGreaterThanOrEqual(2);
    expect.soft(draw(2)).toContain('href="https://github.com/FerroxLabs/murage-releases/releases/tag/v1.0.26"');
    const page = whatsNewContent("1.0.26");
    if (!page) return;
    const copy = [page.hero.title, page.hero.body, page.hero.alt, page.hero.button, ...page.more, page.tilesTitle ?? "", ...page.tiles.flatMap((tile) => [tile.title, tile.body, tile.alt]),
      page.moreTitle ?? "", page.moreSummary ?? "", page.moreAllLabel ?? "", ...(page.moreShort ?? [])].join("\n");
    expect(copy).not.toMatch(/[\u2014\u2013]|--/);
    expect(copy).not.toMatch(/\bsaf(e|ely|ety)\b/i);
    expect(copy).not.toMatch(/composio|price|pricing|cost|cheap|free\b|\$\d|rates?\b/i);
    expect(copy).not.toMatch(/\d+x\b|\bmilliseconds?\b|\bfaster than\b|\binstant/i);
    expect(copy).not.toMatch(/\b(broke|broken|used to|no longer|fixed|bug)\b/i);
    expect(page.hero.title).not.toMatch(/No limits/i);
  });

  // q1026-wnlayout (MAIN-RULING r168 F1): the catch-up title now heads the six tiles, after the one big thing.
  it("introduces the catch-up as highlights", () => {
    const highlights = text(renderAt("1.0.26", 1));
    expect(highlights).toContain("Highlights since 1.0.19");
    expect(text(renderAt("1.0.26", 0)) + highlights).not.toMatch(/everything (?:new )?since 1\.0\.19/i);
  });

  // MAIN-RULING r247 (1): with tools mounted, as a default bot has them, Codex starts a new process each turn (codex.ts "mounted-single-use")
  // and Fuigo's engine closes, so the tile names Claude on Mac and Linux only, as release-notes/1.0.26.md does.
  it("names only Claude on Mac and Linux in the tile about the next reply", () => {
    const tile = whatsNewContent("1.0.26")!.tiles.find((entry) => entry.title === "The next reply starts sooner")!;
    expect({ named: /On Mac and Linux, an active Claude chat/.test(tile.body), others: /Fuigo|Codex|Windows|supported platforms/.test(tile.body) }).toEqual({ named: true, others: false });
  });

  it.each([
    ["P236", "1.0.26", "Turn off Ask before every change", "Use Auto within work folders"],
    ["P238", "1.0.26", "Browses with section, where one click changes how a bot browses", "lets you watch each bot browse"], // r228 (2): watching and choosing shipped in 1.0.25
    ["P242", "1.0.26", "startup screen gives you a next step", "startup screen shows a code"],
    ["P245", "1.0.26", "a bot can ask another bot it has access to.", "If a handoff can't go ahead, Murage tells you why"],
    ["P247", "1.0.26", "Claude bots can edit files in a project's trusted folders", "Claude bots follow a project's Auto"],
    ["P250", "1.0.26", "Turn on phone access to connect to this computer from your phone", "or a shared folder needs it"],
    ["P252", "1.0.26", "saves schedules in your chosen time zone and shows them in your computer's time zone", "shows and saves times in the time zone you chose"],
    ["P257", "1.0.26", "after Murage recognizes the reconnected data drive", "plug your data drive back in and open Murage once"],
    ["P262", "1.0.26", "Send again and Run again appear when you can retry", "Send again and Run again stay available"],
    ["P264", "1.0.26", "After sending, Activity shows that the address was outside your trusted list", "marked for you to review"],
    ["P272", "1.0.24", "When memory is on, a bot can bring relevant details from earlier chats", "Tell a bot something once and it remembers"],
    ["P273", "1.0.24", "Correct a saved fact in Memory", "Correct a fact and the bot remembers"],
    ["P274", "1.0.24", "bots you create start on Automatic if you leave the level at its default", "On a new install, bots start on Automatic"],
    ["P276", "1.0.23", "can reuse a running engine for recently active bots on supported platforms", "stay warm for the bots you use"],
    ["P277", "1.0.23", "An MCP connection can be saved disabled and checked before it is turned on", "checks the connection before it saves"],
    ["P280", "1.0.22", "People in a shared chat can see a notice when Murage withholds private text or a whole reply", "Every reply reaches you"],
    ["P280-tools", "1.0.22", "In your own chat, a bot can keep using its tools while Murage checks memory", "sort through older memories"],
    ["P285", "1.0.20", "A bot can keep answering when its browser is unavailable", "Bots keep answering when a browser or computer tool cannot start"],
    ["P286", "1.0.20", "a reply can finish through ordinary memory changes", "A reply is kept in full when memory changes"],
  ])("scopes the rendered release claim %s", (_key, version, included, removed) => {
    const list = text(renderAt("1.0.26", 2));
    const entries = list.split(/(?=1\.0\.\d+: )/).filter((line) => line.startsWith(`${version}: `));
    expect({ stated: entries.some((line) => line.includes(included)), overclaim: entries.some((line) => line.includes(removed)) })
      .toEqual({ stated: true, overclaim: false });
  });

  it("names every picture by a file that exists", () => {
    const files = new Set(readdirSync(new URL("../assets/whats-new/", import.meta.url)));
    for (const name of Object.keys(WHATS_NEW_ART)) expect(files.has(`${name}.webp`), name).toBe(true);
    for (const page of Object.values(WHATS_NEW_PAGES)) for (const art of [page.hero.art, ...page.tiles.map((tile) => tile.art)]) expect(WHATS_NEW_ART[art], art).toBeTruthy();
  });

  it("opens nothing for a version with no page", () => {
    expect(whatsNewCardCount("1.0.13")).toBe(0);
    expect(renderToStaticMarkup(createElement(WhatsNewDialog, { open: true, version: "1.0.13", onClose: () => {}, onAction: () => {}, releaseNotesUrl: "https://example.invalid" }))).toBe("");
  });

  it("sends the new shortcuts somewhere real", () => {
    const go = (action: Parameters<typeof runWhatsNewAction>[0]) => { const dispatch = vi.fn(); return { went: runWhatsNewAction(action, dispatch, () => {}), calls: dispatch.mock.calls }; };
    expect(go("needsYou")).toEqual({ went: true, calls: [[{ type: "showNeedsYou" }]] });
    expect(go("health")).toEqual({ went: true, calls: [[{ type: "showHealth" }]] });
    expect(go("fuigo")).toEqual({ went: true, calls: [[{ type: "toggleAppSettings", open: true, section: "engines" }]] });
  });

  it("keeps the words and the pictures out of the first paint", () => {
    // Code only: the header comment may point at the pages file by name.
    const lib = readFileSync(new URL("../lib/whats-new.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    expect(lib).not.toMatch(/whats-new-pages|WhatsNewDialog|\.webp/);
    const pages = readFileSync(new URL("./whats-new-pages.ts", import.meta.url), "utf8");
    expect(pages).not.toMatch(/^import /m);
  });
});

it("shows where work happens in a new project in the current What's New", () => {
  const html = text(renderToStaticMarkup(createElement(WhatsNewCard, {
    index: 0, version: APP_VERSION, releaseNotesUrl: "https://example.test/notes",
    onNext: () => {}, onClose: () => {}, onAction: () => {},
  })));
  expect(html).toContain("New projects use Main and threads.");
  expect(html).toContain("Bots suggest next steps unless you turned them off.");
});
