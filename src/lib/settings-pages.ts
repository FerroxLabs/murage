// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The 1.0.19 Settings pages: 13 sidebar pages plus the Messaging tab under Apps, under the five approved headings (1.0.26),
// each bot's own row having no page of its own here: its rows are bots, and past five of them one list page, Browse bots
// (BROWSE_BOTS_ROUTE, not one of the 13).
//
// Every one of the 20 older section ids stays valid for good (deep links, What's new tiles, published
// announcements): the 13 are pages, the rest are aliases that land on a page and an anchor on it. Plain data, no words
// and no components: it rides the first paint like lib/settings-sections.ts.
//
// Pages are filled through the contract in SETTINGS-SHELL-CONTRACT-1019.md (components/settings/page-registry.tsx):
// this file is the shell's and changes only with the shell.
import type { AppSettingsSection } from "./settings-sections";

/** Headings in sidebar order: the five approved names (Sean 11-20 v4 decision 5, frozen v10 rail): Keys & engines, Tools &
 *  access, Phone & messaging, Bots, This app. "top" is Overview, drawn with no heading (v10). "bots" is Browse bots and the
 *  crumb over a bot's page: the sidebar draws no group of its own for it, each bot's row sits in Bots (BOT_ROWS_GROUP).
 *  The older headings stay as search words (OLD_GROUP_NAMES). */
export type SettingsPageGroup = "top" | "keys" | "access" | "phone" | "allBots" | "bots" | "app";

export type SettingsPage =
  | "overview"
  | "general"
  | "calls"
  | "bots"
  | "rules"
  | "tools"
  | "skills"
  | "memory"
  | "models"
  | "webSearch"
  | "connections"
  | "messaging"
  | "computer"
  | "companion"
  | "backups"
  | "usage"
  | "about";

/** v10 pages whose body is one live list (what changed, every bot, the tool switches), not registry cards: they have no card in
 *  the card registry or the settings model yet, so the "every page has a card" checks skip them. */
export const LIST_PAGES: readonly SettingsPage[] = ["overview", "bots", "tools"];

/** The list page past five bots (section 2.1). A route, not one of the 13 pages. */
export const BROWSE_BOTS_ROUTE = "browseBots" as const;

export type SettingsAlias = Exclude<AppSettingsSection, SettingsPage | typeof BROWSE_BOTS_ROUTE>;

export interface SettingsPageEntry {
  id: SettingsPage;
  group: SettingsPageGroup;
  /** Hidden on any surface that is not the confirmed desktop (same rule as sectionsForSurface). */
  desktopOnly?: boolean;
  /** Shown in Simple mode (LOCKED 2.5: about seven). The single place that says which pages Simple has. */
  simple: boolean;
}

export const SETTINGS_PAGE_GROUPS: readonly SettingsPageGroup[] = ["top", "keys", "access", "phone", "allBots", "bots", "app"];

/** The groups that draw no heading (and no crumb or optgroup) of their own: Overview stands alone. */
export const UNHEADED_GROUPS: ReadonlySet<SettingsPageGroup> = new Set(["top"]);

/** The heading each bot's own row is drawn under, after that heading's pages: Bots, drawn even when Simple hides its pages. */
export const BOT_ROWS_GROUP: SettingsPageGroup = "allBots";

/** Sidebar order, by the v10 rail: Overview; Models & engines, Search, images and dictation, Usage; Tools, Connected apps,
 *  Computer & browser; Messaging, Phone and other devices, Calls; Bots, How every bot behaves, Skills, Memory; General,
 *  Backups, About & help. */
export const SECTION_PAGES: readonly SettingsPageEntry[] = [
  { id: "overview", group: "top", simple: true },
  { id: "models", group: "keys", simple: true },
  { id: "webSearch", group: "keys", desktopOnly: true, simple: false },
  { id: "usage", group: "keys", simple: true },
  { id: "tools", group: "access", desktopOnly: true, simple: false },
  { id: "connections", group: "access", simple: true },
  { id: "computer", group: "access", desktopOnly: true, simple: true },
  { id: "messaging", group: "phone", simple: true },
  { id: "companion", group: "phone", desktopOnly: true, simple: true },
  // LOCKED 2.4: a phone gets Calls (off for today and the history; the bots' own calling setup stays on the computer)
  // and a read-only Models & engines.
  { id: "calls", group: "phone", simple: false },
  { id: "bots", group: "allBots", desktopOnly: true, simple: false },
  { id: "rules", group: "allBots", desktopOnly: true, simple: true },
  { id: "skills", group: "allBots", desktopOnly: true, simple: false },
  { id: "memory", group: "allBots", desktopOnly: true, simple: false },
  { id: "general", group: "app", simple: true },
  { id: "backups", group: "app", desktopOnly: true, simple: true },
  { id: "about", group: "app", simple: true },
];

/** The headings on the full Settings page (settings-page-2 DESIGN.md section 2), as locale keys: Models and who pays, What bots
 *  can use, Phone and messaging, Every bot, This app. A group without one keeps its heading. Ids, order and pages are the same. */
export const NEW_GROUP_NAMES: Readonly<Partial<Record<SettingsPageGroup, string>>> = {
  keys: "settings.names.group.keys",
  access: "settings.names.group.access",
  phone: "settings.names.group.phone",
  allBots: "settings.names.group.allBots",
};

/** The heading each page sat under before the approved names, as locale keys: still found by Settings search and the
 *  palette (decision 5: "the old names stay as search aliases"). */
export const OLD_GROUP_NAMES: Readonly<Record<SettingsPage, readonly string[]>> = {
  overview: ["settings.group.you"],
  general: ["settings.group.you"],
  calls: ["settings.group.you"],
  bots: ["settings.group.allBots"],
  rules: ["settings.group.allBots"],
  tools: ["settings.group.allBots"],
  skills: ["settings.group.allBots"],
  memory: ["settings.group.allBots"],
  models: ["settings.group.ai"],
  webSearch: ["settings.group.ai"],
  connections: ["settings.group.reach"],
  messaging: ["settings.group.reach"],
  computer: ["settings.group.reach"],
  companion: ["settings.group.reach"],
  backups: ["settings.group.app"],
  usage: ["settings.group.app"],
  about: ["settings.group.app"],
};

export interface SettingsTarget { section: SettingsPage; anchor: string | null }

/** An old id to the page and the anchor it lands on. The anchor is a DOM id the target card renders; when that card is
 *  `advanced` (settings-cards.ts) the opener opens the page's Advanced section first, then scrolls and focuses.
 *  `computer` became a page of its own in 1.0.19; `images` and `voice` are sections of Search, images and dictation. */
export const SECTION_ALIASES: Readonly<Record<SettingsAlias, { section: SettingsPage; anchor: string | null }>> = {
  channels: { section: "messaging", anchor: "telegram-settings-title" },
  aboutMe: { section: "general", anchor: "about-me-heading" },
  // v10: Bot defaults is the Rules page; Providers and Engines are the first two cards of Models & engines.
  botDefaults: { section: "rules", anchor: null },
  houseRules: { section: "rules", anchor: "house-rules-heading" },
  providers: { section: "models", anchor: "models-heading" },
  engines: { section: "models", anchor: "engines-heading" },
  images: { section: "webSearch", anchor: "image-settings-heading" },
  voice: { section: "webSearch", anchor: "voice-settings-heading" },
  // Keep published links working after the controls moved into regular Settings.
  experimental: { section: "skills", anchor: "skill-recorder-heading" },
  // 1.0.3 attachment storage (fix/103-attachment-cap): the Storage card sits on the Backups page
  storage: { section: "backups", anchor: "storage-heading" },
};

const PAGE_IDS = new Set<string>(SECTION_PAGES.map((entry) => entry.id));

export function isSettingsPage(id: unknown): id is SettingsPage {
  return typeof id === "string" && PAGE_IDS.has(id);
}

/** Any section id, or anything else, to where it lands. Unknown input lands on General, as normalizeSettingsSection does.
 *  Browse bots is a route (BROWSE_BOTS_ROUTE), not a page: the modal reads it by name before this, so here it is General. */
export function resolveSettingsSection(id: unknown): SettingsTarget {
  if (isSettingsPage(id)) return { section: id, anchor: null };
  if (typeof id === "string" && Object.prototype.hasOwnProperty.call(SECTION_ALIASES, id)) {
    const alias = SECTION_ALIASES[id as SettingsAlias];
    return { section: alias.section, anchor: alias.anchor };
  }
  return { section: "general", anchor: null };
}

export function settingsPageGroup(id: SettingsPage): SettingsPageGroup {
  return SECTION_PAGES.find((entry) => entry.id === id)?.group ?? "top";
}

/** The pages Simple shows, in sidebar order. */
export function simplePages(): SettingsPage[] {
  return SECTION_PAGES.filter((entry) => entry.simple).map((entry) => entry.id);
}

/** True when `id` (a page or any older id) lands on a page Simple shows. Browse bots is always on offer. */
export function isSimpleTarget(id: unknown): boolean {
  if (id === BROWSE_BOTS_ROUTE) return true;
  const page = resolveSettingsSection(id).section;
  return SECTION_PAGES.find((entry) => entry.id === page)?.simple === true;
}
