// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Settings pages and published aliases are data only. This file rides the first paint.
import type { AppSettingsSection } from "./settings-sections";

export type SettingsPageGroup = "top" | "keys" | "access" | "phone" | "allBots" | "bots" | "app" | "help";

export type AIPage = "models" | "subscriptions" | "providers" | "engines" | "localModels" | "whoPays" | "usage";

export type SettingsPage =
  | AIPage
  | "overview"
  | "general"
  | "calls"
  | "bots"
  | "rules"
  | "tools"
  | "skills"
  | "memory"
  | "browser"
  | "mcp"
  | "remote"
  | "repair"
  | "connections"
  | "messaging"
  | "computer"
  | "companion"
  | "backups"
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
  /** Simple keeps all pages. Surface restrictions still apply. */
  simple: boolean;
}

export const SETTINGS_PAGE_GROUPS: readonly SettingsPageGroup[] = ["top", "keys", "allBots", "access", "phone", "bots", "app", "help"];

/** The groups that draw no heading (and no crumb or optgroup) of their own: Overview stands alone. */
export const UNHEADED_GROUPS: ReadonlySet<SettingsPageGroup> = new Set(["top"]);

/** Each bot has a row under Bots, after the group's pages. */
export const BOT_ROWS_GROUP: SettingsPageGroup = "allBots";

export const SECTION_PAGES: readonly SettingsPageEntry[] = [
  { id: "overview", group: "top", simple: true },
  { id: "models", group: "keys", simple: true },
  { id: "subscriptions", group: "keys", simple: true },
  { id: "usage", group: "keys", simple: true },
  { id: "whoPays", group: "keys", simple: true },
  { id: "providers", group: "keys", simple: true },
  { id: "engines", group: "keys", simple: true },
  { id: "localModels", group: "keys", simple: true },
  { id: "bots", group: "allBots", desktopOnly: true, simple: true },
  { id: "rules", group: "allBots", desktopOnly: true, simple: true },
  { id: "memory", group: "allBots", desktopOnly: true, simple: true },
  { id: "connections", group: "access", simple: true },
  { id: "skills", group: "access", desktopOnly: true, simple: true },
  { id: "browser", group: "access", desktopOnly: true, simple: true },
  { id: "computer", group: "access", desktopOnly: true, simple: true },
  { id: "tools", group: "access", desktopOnly: true, simple: true },
  { id: "mcp", group: "access", simple: true },
  { id: "companion", group: "phone", desktopOnly: true, simple: true },
  { id: "remote", group: "phone", desktopOnly: true, simple: true },
  { id: "messaging", group: "phone", simple: true },
  // A phone can turn calls off for today and read its history. Its computer still owns setup.
  { id: "calls", group: "phone", simple: true },
  { id: "general", group: "app", simple: true },
  { id: "backups", group: "app", desktopOnly: true, simple: true },
  { id: "about", group: "app", simple: true },
  { id: "repair", group: "help", simple: true },
];

export const AI_PAGES = SECTION_PAGES.filter(page => page.group === "keys").map(page => page.id);

/** The headings on the full Settings page (settings-page-2 DESIGN.md section 2), as locale keys: Models and who pays, What bots
 *  can use, Phone and messaging, Every bot, This app. A group without one keeps its heading. Ids, order and pages are the same. */
export const NEW_GROUP_NAMES: Readonly<Partial<Record<SettingsPageGroup, string>>> = {
  access: "settings.names.group.access",
  phone: "settings.r5.group.reach",
  allBots: "settings.menu.allBots",
  help: "settings.help.help",
};

/** The heading each page sat under before the approved names, as locale keys: still found by Settings search and the
 *  palette (decision 5: "the old names stay as search aliases"). */
const oldAI = ["settings.group.ai", "settings.menu.keys", "settings.names.group.keys"];
const oldPhone = "settings.names.group.phone";
export const OLD_GROUP_NAMES: Readonly<Record<SettingsPage, readonly string[]>> = {
  overview: ["settings.group.you"],
  general: ["settings.group.you"],
  calls: ["settings.group.you", oldPhone],
  bots: ["settings.group.allBots"],
  rules: ["settings.group.allBots"],
  tools: ["settings.group.allBots", ...oldAI],
  skills: ["settings.group.allBots"],
  memory: ["settings.group.allBots"],
  models: oldAI,
  subscriptions: oldAI,
  providers: oldAI,
  engines: oldAI,
  localModels: oldAI,
  whoPays: oldAI,
  browser: ["settings.group.reach"],
  remote: ["settings.group.reach", oldPhone],
  repair: ["settings.group.app"],
  connections: ["settings.group.reach"],
  messaging: ["settings.group.reach", oldPhone],
  mcp: ["settings.group.reach", "settings.page.connections"],
  computer: ["settings.group.reach"],
  companion: ["settings.group.reach", oldPhone],
  backups: ["settings.group.app"],
  usage: ["settings.group.app", "settings.menu.keys", "settings.names.group.keys"],
  about: ["settings.group.app"],
};

export interface SettingsTarget { section: SettingsPage; anchor: string | null }

/** An old id to the page and the anchor it lands on. The anchor is a DOM id the target card renders; when that card is
 *  `advanced` (settings-cards.ts) the opener opens the page's Advanced section first, then scrolls and focuses.
 *  `computer` became a page of its own in 1.0.19; `images` and `voice` are sections of Search, images and dictation. */
export const SECTION_ALIASES: Readonly<Record<SettingsAlias, { section: SettingsPage; anchor: string | null }>> = {
  channels: { section: "messaging", anchor: "telegram-settings-title" },
  aboutMe: { section: "general", anchor: "about-me-heading" },
  // Bot defaults is the Rules page.
  botDefaults: { section: "rules", anchor: null },
  houseRules: { section: "rules", anchor: "house-rules-heading" },
  webSearch: { section: "tools", anchor: "search-settings-heading" },
  images: { section: "tools", anchor: "image-settings-heading" },
  voice: { section: "tools", anchor: "voice-settings-heading" },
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
