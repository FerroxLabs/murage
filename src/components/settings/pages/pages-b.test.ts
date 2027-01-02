// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.19 Settings pages 8 to 13 and Apps > Messaging (SETPAGES-B): each page lists every registered card once, with the registry's
// anchor, marks the Simple cards the lock names, and renders a stub (never nothing) where the surface cannot use a card.
// The pages as a person sees them are driven in e2e/settings-pages-b.human.spec.ts.
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";

import "@/lib/settings-copy";
import { SETTINGS_CARDS } from "@/lib/settings-card-registry";
import { pageCardProblems, visibleCards } from "@/lib/settings-page-contract";
import { isAdvancedOnlyCard, isSimpleCard } from "@/lib/settings-simple-cards";
import { aboutCards } from "./AboutPage";
import { backupsCards } from "./BackupsPage";
import { ChannelsPageBody, channelsCards } from "./ChannelsPage";
import { SECTION_ALIASES } from "@/lib/settings-pages";
import { SETTINGS_V10_PAGE_LOADERS } from "../page-registry";
import { companionCards } from "./CompanionPage";
import McpPage from "./McpPage";
import { resolveSettingsCard } from "@/lib/settings-card-registry";
import { computerCards } from "./ComputerPage";
import ConnectionsPage, { ConnectedAppsCard, connectionsCards } from "./ConnectionsPage";
import { skillsCards } from "./SkillsPage";
import { BotEmailReadoutView } from "./BotEmailReadout";
import { PluginsPanel } from "../../PluginsPanel";
import type { EmailStatusState } from "@/lib/bot-email";
import { usageCards } from "./UsagePage";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { config: { composio: { configured: true, mode: "managed" }, flux: { configured: true } }, bots: [] }, dispatch: vi.fn() }),
}));

const html = (node: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(node).replaceAll("&#x27;", "'");
const ids = (cards: readonly { id: string }[]) => cards.map((card) => card.id);

describe("About and help (page 13)", () => {
  const desktop = aboutCards({ desktop: true, cloud: false });
  it("lists every registered card once with the registry's anchor", () => {
    expect(pageCardProblems("about", desktop, SETTINGS_CARDS)).toEqual([]);
  });
  it("keeps news and updates available in Simple", () => {
    const simple = visibleCards(desktop, "simple");
    expect(ids(simple.shown)).toEqual(["about.version", "about.whats-new", "about.news"]);
    expect(simple.hidden).toBe(3);
    expect(visibleCards(desktop, "advanced").hidden).toBe(0);
  });
  it("keeps the About cards in order, Updates and Previous version inside Version and Announcements inside News", () => {
    expect(ids(desktop)).toEqual(["about.version", "about.whats-new", "about.news", "about.diagnostics", "about.setup", "about.shortcuts"]);
    expect(resolveSettingsCard("about.health")).toMatchObject({ section: "repair", anchor: "health-heading" });
  });
  it("on a phone stubs the cards that need the computer instead of dropping them", () => {
    const phone = aboutCards({ desktop: false, cloud: false });
    for (const id of ["about.news", "about.diagnostics", "about.setup"]) {
      const out = html(phone.find((card) => card.id === id)!.render() as never);
      expect(out, id).toContain("data-settings-stub");
    }
  });
});


describe("Connected apps (page 8)", () => {
  const cards = connectionsCards({ desktop: true, cloud: false });
  it("lists apps and email in both modes after tools and Claude Code import move", () => {
    expect(pageCardProblems("connections", cards, SETTINGS_CARDS)).toEqual([]);
    expect(ids(visibleCards(cards, "simple").shown)).toEqual(["connections.apps", "connections.bot-email"]);
    expect(visibleCards(cards, "simple").hidden).toBe(0);
    expect(ids(visibleCards(cards, "advanced").shown)).toEqual(["connections.apps", "connections.bot-email"]);
  });
  it("on a phone keeps the app and email readout stubs and the Claude Code import stub in Skills", () => {
    const phone = { desktop: false, cloud: false };
    const importCard = skillsCards(phone).find((card) => card.id === "connections.claude-code")!;
    for (const card of [...connectionsCards(phone), importCard]) expect(html(card.render() as never), card.id).toContain("data-settings-stub");
  });
  it("embeds the catalog and standalone MCP tools without a second modal or close button, with real anchor controls", () => {
    const apps = html(cards.find((card) => card.id === "connections.apps")!.render() as never);
    const tools = html(createElement(McpPage, { page: "mcp", mode: "simple", desktop: true, cloud: false, anchor: null }));
    expect(apps).not.toContain("data-mcp-embedded");
    expect(apps).toContain('data-plugins-embedded="true"');
    expect(apps).toContain(">All</button>");
    expect(apps).toContain("Needs you");
    expect(apps).toContain("Not connected");
    expect(apps).toContain("Connected");
    expect(apps).toContain('data-setting-control="connections-heading"');
    expect(apps).toContain('aria-controls=');
    expect(apps).toContain('tabindex="-1"');
    expect(tools).toContain('data-mcp-embedded="true"');
    expect(tools).toContain('data-setting-control="mcp-servers-heading"');
    for (const out of [apps, tools]) {
      expect(out).not.toContain('role="dialog"');
      expect(out).not.toContain('aria-modal=');
      expect(out).not.toContain("Close connected apps");
      expect(out).not.toContain("plugins-title");
    }
    const modal = html(createElement(PluginsPanel));
    expect(modal).toContain('role="dialog"');
    expect(modal).toContain("Close connected apps");
  });
  it.each(["simple", "advanced"] as const)("v10: Messaging is its own page in %s, no longer a tab of Connected apps", (mode) => {
    const props = { page: "messaging" as const, mode, desktop: false, cloud: false, anchor: "telegram-settings-title" };
    const apps = html(createElement(ConnectionsPage, { ...props, page: "connections" as const }));
    expect(apps).not.toContain(">Messaging apps<");
    for (const card of channelsCards(props)) expect(apps.split(`id="${card.anchor}"`)).toHaveLength(1);
    const out = html(createElement(ChannelsPageBody, props));
    expect(Object.hasOwn(SETTINGS_V10_PAGE_LOADERS, "messaging")).toBe(true);
    for (const card of channelsCards(props).filter((card) => mode === "advanced" || card.simple)) {
      expect(out.split(`id="${card.anchor}"`)).toHaveLength(2);
    }
  });
  it("keeps the app list first: the ready note follows it, and Refresh sits in the tabs row, so Add account is not pushed down", () => {
    const card = html(createElement(ConnectedAppsCard, {}));
    expect(card).toContain("Connected apps service is ready");
    expect(card.indexOf("data-plugins-embedded")).toBeGreaterThan(-1);
    expect(card.indexOf("Connected apps service is ready")).toBeGreaterThan(card.indexOf("data-plugins-embedded"));
  });
  it("opens the legacy Channels route on the Messaging page (v10: a page of its own, not a tab of Connected apps)", () => {
    const target = SECTION_ALIASES.channels;
    expect(target.section).toBe("messaging");
    const out = html(createElement(ChannelsPageBody, { anchor: target.anchor, mode: "simple", desktop: false, cloud: false }));
    expect(out).toContain('id="telegram-settings-title"');
    expect(out).not.toContain('id="slack-app-setup-heading"');
  });
  it.each([{ desktop: false, cloud: false }, { desktop: true, cloud: true }, { desktop: undefined, cloud: false }])("retains readouts and stubs tools on $desktop/$cloud", (surface) => {
    const remote = connectionsCards(surface);
    expect(html(remote.find((card) => card.id === "connections.apps")!.render() as never)).toContain('data-plugins-embedded="true"');
    expect(html(remote.find((card) => card.id === "connections.bot-email")!.render() as never)).toContain('data-testid="bot-email-readout"');
    const mcp = html(createElement(McpPage, { ...surface, page: "mcp", mode: "simple", anchor: null }));
    expect(mcp).toContain('data-settings-stub="other-surface"');
    expect(mcp).not.toContain("data-mcp-embedded");
  });
  it("shows email state, usage, addresses and stale information without account mutation controls or prices", () => {
    const status: EmailStatusState = { kind: "on", view: {
      enabled: true, accountState: "active", termsVersion: null, limits: {}, priceNote: "desktop-only-price",
      removing: [{ botId: "ada", address: "ada@example.test" }], otherSetups: [{ inboxId: "old", address: "old@example.test" }],
      accountSends: { today: 2, perDay: 10 }, staleNote: "last confirmed email status", ownerKeyLine: "sign-in status", reasonLine: "account reason",
    } };
    const out = html(createElement(BotEmailReadoutView, { status, fluxReady: true, chief: "Nova" }));
    for (const text of ["Bot email is on", "ada@example.test", "old@example.test", "2 of 10", "last confirmed email status", "sign-in status", "account reason"]) expect(out).toContain(text);
    expect(out).toContain('data-settings-stub="other-surface"');
    expect(out).not.toContain('role="switch"');
    expect(out).not.toContain("desktop-only-price");
  });
  it.each<EmailStatusState>([
    { kind: "checking", note: "Waiting for confirmation" }, { kind: "flux-refused", line: "Key refused" },
    { kind: "flux-sign-in", line: "Email scope required" }, { kind: "flux-line", line: "Rollout pending" },
  ])("keeps the email gate's readout: $kind", (status) => {
    const out = html(createElement(BotEmailReadoutView, { status, fluxReady: true, chief: "Nova" }));
    expect(out).toContain("line" in status ? status.line : status.kind === "checking" ? status.note! : "");
    expect(out).not.toContain("Bot email is off");
  });
});

describe("Messaging apps (Apps tab)", () => {
  const cards = channelsCards({ desktop: true, cloud: false });
  it("lists the eight registered cards once in app order; keeps WhatsApp access visible, with two private setups folded", () => {
    expect(pageCardProblems("messaging", cards, SETTINGS_CARDS)).toEqual([]);
    expect(ids(cards)).toEqual(["channels.telegram", "channels.slack", "channels.slack-setup", "channels.discord", "channels.discord-setup", "channels.whatsapp", "channels.allow-lists", "channels.whatsapp-groups"]);
    expect(ids(visibleCards(cards, "simple").shown)).toEqual(["channels.telegram", "channels.slack", "channels.discord", "channels.whatsapp", "channels.allow-lists", "channels.whatsapp-groups"]);
    expect(visibleCards(cards, "simple").hidden).toBe(2);
  });
  it("on a phone stubs every card instead of dropping it", () => {
    for (const card of channelsCards({ desktop: false, cloud: false })) expect(html(card.render() as never), card.id).toContain("data-settings-stub");
  });
});

describe("Backups (page 11)", () => {
  it("lists both registered cards once; Simple keeps both backups and storage cleanup", () => {
    const cards = backupsCards("simple");
    expect(pageCardProblems("backups", cards, SETTINGS_CARDS)).toEqual([]);
    expect(ids(visibleCards(cards, "simple").shown)).toEqual(["backups.backups", "backups.storage"]);
    expect(ids(visibleCards(cards, "advanced").shown)).toEqual(["backups.backups", "backups.storage"]);
  });
});

describe("Usage (page 12)", () => {
  it("lists the six registered cards once; Simple opens with account usage, followed by bot, routine and Flux limit, Advanced adds the learning meters and the monthly limit", () => {
    const cards = usageCards();
    expect(pageCardProblems("usage", cards, SETTINGS_CARDS)).toEqual([]);
    expect(ids(visibleCards(cards, "simple").shown)).toEqual(["usage.account", "usage.by-bot", "usage.by-routine", "usage.spend-limit"]);
    expect(ids(visibleCards(cards, "advanced").shown)).toEqual(["usage.account", "usage.by-bot", "usage.by-routine", "usage.spend-limit", "usage.learning", "memory.limit"]);
  });
  it("filters Simple from the shared order without changing cards or anchors", () => {
    const cards = usageCards();
    expect(cards.map(({ anchor }) => anchor)).toEqual(["plan-usage-heading", "usage-heading", "usage-by-routine-heading", "spend-limit-heading", "usage-learning-heading", "memory-limit-heading"]);
    const simple = visibleCards(cards, "simple");
    expect(simple.shown).toEqual(cards.filter((card) => card.simple));
    for (const card of simple.shown) expect(cards).toContain(card);
    expect(simple.hidden).toBe(2);
    expect(visibleCards(cards, "advanced").hidden).toBe(0);
  });
  it("the monthly learning limit moved here from Memory and kept its id and anchor", () => {
    const entry = SETTINGS_CARDS.find((card) => card.id === "memory.limit");
    expect(entry?.section).toBe("usage");
    expect(entry?.anchor).toBe("memory-limit-heading");
  });
});

describe("Computer and Browser", () => {
  const cards = computerCards([]);
  it("lists every registered Computer card once and keeps its everyday controls in Simple", () => {
    expect(pageCardProblems("computer", cards, SETTINGS_CARDS)).toEqual([]);
    expect(ids(cards)).toEqual(["computer.permissions", "computer.default", "computer.stop", "companion.computer", "computer.folders", "companion.vps", "companion.script-access"]);
    expect(ids(visibleCards(cards, "simple").shown)).toEqual(["computer.permissions", "computer.default", "computer.stop"]);
    expect(visibleCards(cards, "simple").hidden).toBe(4);
    expect(ids(visibleCards(cards, "advanced").shown)).toEqual(ids(cards));
    expect(visibleCards(cards, "advanced").hidden).toBe(0);
  });
  it("opens the Browser switch at its old anchor and leaves the separate desktop on Computer", () => {
    expect(resolveSettingsCard("companion.browser")).toMatchObject({ section: "browser", anchor: "browser-settings-heading" });
    expect(isAdvancedOnlyCard("browser", "companion.browser")).toBe(false);
    expect(resolveSettingsCard("companion.computer")).toMatchObject({ section: "computer", anchor: "computer-settings-heading" });
    expect(isAdvancedOnlyCard("computer", "companion.computer")).toBe(true);
  });
});

describe("Phone and other devices (page 10)", () => {
  it("lists the pairing card once in Simple and Advanced with no hidden cards", () => {
    const cards = companionCards(undefined);
    expect(pageCardProblems("companion", cards, SETTINGS_CARDS)).toEqual([]);
    expect(ids(visibleCards(cards, "simple").shown)).toEqual(["companion.pairing"]);
    expect(visibleCards(cards, "simple").hidden).toBe(0);
    expect(visibleCards(cards, "advanced").hidden).toBe(0);
  });
  it("keeps pairing in its canonical home with the same card and anchor in both modes", () => {
    const cards = companionCards(undefined);
    const simple = visibleCards(cards, "simple").shown[0]!;
    expect(simple).toBe(visibleCards(cards, "advanced").shown[0]);
    expect(simple.anchor).toBe("companion-heading");
    expect(isAdvancedOnlyCard("companion", simple.id)).toBe(false);
    expect(computerCards([]).some((card) => card.id === simple.id)).toBe(false);
  });
});

describe("the Simple card list (settings-simple-cards.ts) says what the page files say", () => {
  const pages = {
    connections: connectionsCards({ desktop: true, cloud: false }), messaging: channelsCards({ desktop: true, cloud: false }), backups: backupsCards("simple"),
    usage: usageCards(), about: aboutCards({ desktop: true, cloud: false }), computer: computerCards([]), companion: companionCards(undefined),
  } as const;
  for (const [page, cards] of Object.entries(pages)) {
    it(`${page}: every card's simple flag matches the list, so the disclosure and search agree about Advanced`, () => {
      for (const card of cards) {
        expect(isSimpleCard(card.id), card.id).toBe(card.simple);
        expect(isAdvancedOnlyCard(page as never, card.id), card.id).toBe(!card.simple);
      }
    });
  }
});
