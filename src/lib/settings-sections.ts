// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The App Settings sections and their groups.
//
// Plain data, apart from the modal, so the store (normalizeSettingsSection),
// the command palette and the modal read one list. The modal is its own lazy
// chunk; this file rides the first paint, so it holds no icons, no components
// and no search words (those are lib/settings-search.ts, loaded with the
// modal or when the palette opens).
//
// Ids are a contract. They arrive from deep links all over the app, from the
// What's new tiles and from server-sent announcements (lib/announcements.ts),
// so an id is never removed or renamed: a label can change, the id stays.
// 0.1.62 added botDefaults, images, webSearch, voice and about; 1.0.3 added storage.
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { newSettingsNames } from "./settings-new-pages";
import { AI_PAGES, type AIPage, NEW_GROUP_NAMES, SETTINGS_PAGE_GROUPS, type SettingsPage, type SettingsPageGroup } from "./settings-pages";

/** The groups the sidebar draws (lib/settings-pages.ts): Keys & engines, Tools & access, Phone & messaging, Bots, This app. */
export type AppSettingsGroup = SettingsPageGroup;

export type AppSettingsSection =
  | AIPage
  | "overview"
  | "general"
  | "calls"
  | "browseBots"
  | "aboutMe"
  | "bots"
  | "rules"
  | "tools"
  | "messaging"
  | "botDefaults"
  | "houseRules"
  | "skills"
  | "memory"
  | "images"
  | "webSearch"
  | "voice"
  | "connections"
  | "mcp"
  | "computer"
  | "browser"
  | "remote"
  | "repair"
  | "channels"
  | "companion"
  | "backups"
  | "storage"
  | "about"
  | "experimental";

export interface SettingsSectionEntry {
  id: AppSettingsSection;
  group: AppSettingsGroup;
  /** Hidden on any surface that is not the confirmed desktop. */
  desktopOnly?: boolean;
}

export const SETTINGS_GROUPS: readonly AppSettingsGroup[] = SETTINGS_PAGE_GROUPS;

// `desktopOnly` is not a tidiness flag. Most of these are the credential and
// execution surface of the app: API keys, the VPS connection, the engine CLI
// installers, the local VM controls. A paired phone was rendering every one
// of them: readable, editable, on a device that is only supposed to be able
// to read conversations. The door already refuses the routes behind them, so
// nothing could execute, but a key on screen is a key disclosed.
//
// Phone is here for a different reason: on a phone it is an offer to do the
// thing you have already done.
//
// Calls and Models & engines are on a phone too (LOCKED 2.4): Calls because the server admits "off for today" and the
// history from the paired phone; Models & engines as a read-only page, its engine list as a readout and every card
// that takes a key or a command line as the onComputer stub (no key ever renders away from the desktop).
export const SETTINGS_SECTIONS: readonly SettingsSectionEntry[] = [
  { id: "overview", group: "top" },
  ...AI_PAGES.map((id) => ({ id, group: "keys" as const })),
  { id: "bots", group: "allBots", desktopOnly: true },
  { id: "rules", group: "allBots", desktopOnly: true },
  { id: "botDefaults", group: "allBots", desktopOnly: true },
  { id: "houseRules", group: "allBots", desktopOnly: true },
  { id: "memory", group: "allBots", desktopOnly: true },
  { id: "images", group: "access", desktopOnly: true },
  { id: "webSearch", group: "access", desktopOnly: true },
  { id: "voice", group: "access", desktopOnly: true },
  { id: "tools", group: "access", desktopOnly: true },
  // Apps and its legacy Messaging route render remote readouts and guard individual desktop actions.
  { id: "connections", group: "access" },
  { id: "computer", group: "access", desktopOnly: true },
  { id: "browser", group: "access", desktopOnly: true },
  { id: "skills", group: "access", desktopOnly: true },
  { id: "experimental", group: "access", desktopOnly: true },
  { id: "mcp", group: "access" },
  { id: "channels", group: "phone" },
  { id: "messaging", group: "phone" },
  { id: "companion", group: "phone", desktopOnly: true },
  { id: "remote", group: "phone", desktopOnly: true },
  { id: "calls", group: "phone" },
  // Each bot's list page, past five bots (1.0.19 shell): a route, not one of the 13 pages.
  { id: "browseBots", group: "bots", desktopOnly: true },
  { id: "general", group: "app" },
  { id: "aboutMe", group: "app", desktopOnly: true },
  { id: "backups", group: "app", desktopOnly: true },
  { id: "storage", group: "app", desktopOnly: true },
  { id: "about", group: "app" },
  { id: "repair", group: "help" },
];

const SECTION_IDS = new Set<string>(SETTINGS_SECTIONS.map((entry) => entry.id));

/** The one door every section request goes through (store.tsx). A known id
 *  passes as it is; anything else, a stale stored value or a target this
 *  build does not know, lands on General rather than on nothing. When an id
 *  is ever renamed, its alias goes here. */
export function normalizeSettingsSection(id: unknown): AppSettingsSection {
  return typeof id === "string" && SECTION_IDS.has(id) ? (id as AppSettingsSection) : "general";
}

/** The v10 ids that keep their older page's words (and its translations): Rules is Bot defaults, Messaging is Messaging apps. */
const WORDS_OF: Partial<Record<AppSettingsSection, AppSettingsSection>> = { rules: "botDefaults", messaging: "channels" };

/** The ids v10 adds. Their words are plain English kept here (like the Phone calls card name in the card registry): a locale
 *  key would owe all seven language packs and their review ledger, which the three words below do not yet have. */
const NEW_V10 = new Set<AppSettingsSection>(["overview", "bots", "tools"]);
const V10_ENGLISH: Readonly<Record<string, { label: string; note: string }>> = {
  overview: { label: "Overview", note: "What changed lately and where to look next." },
  bots: { label: "Bots", note: "Every bot in one list, with level and Archive for several at once." },
  tools: { label: "Tools", note: "Which tools bots may use, in one list." },
};
const v10Word = (kind: "section" | "page" | "pageNote", id: string): string => V10_ENGLISH[id]![kind === "pageNote" ? "note" : "label"];

/** The full Settings page has these three in every language, and its own line under six titles (settings-page-2 DESIGN.md). */
const NEW_LABELS: Partial<Record<AppSettingsSection, string>> = { overview: "projects.tabs.overview", bots: "settings.menu.bots", tools: "settings.claudeCode.toolsHeading" };
const R5_PAGE_LABELS: Partial<Record<AppSettingsSection, string>> = {
  bots: "settings.r5.bots",
  rules: "settings.r5.rules",
  browser: "settings.bot.browser.title",
  computer: "settings.bot.computer.title",
  tools: "settings.r5.tools",
  mcp: "settings.r5.mcp",
  companion: "settings.r5.companion",
  remote: "settings.r5.remote",
  calls: "settings.r5.calls",
  backups: "settings.r5.backups",
  about: "settings.r5.about",
  repair: "settings.r5.repair",
};
const R5_NOTES = new Set<AppSettingsSection>(["browser", "computer", "companion", "remote", "mcp", "repair"]);

const NEW_NOTES = new Set<AppSettingsSection>(["overview", "about", "companion", "bots", "tools"]);
/** A word of the full Settings page; null while that is not shown, or until the Settings pack that holds it has loaded. */
function newWord(key: string | undefined): string | null {
  if (!key || !newSettingsNames()) return null;
  const word = t(key as LocaleKey);
  return word === key ? null : word;
}

const isAIPage = (id: AppSettingsSection): id is AIPage => AI_PAGES.some(page => page === id);
const r5Label = (id: AppSettingsSection) => {
  const key = R5_PAGE_LABELS[id];
  if (!key) return null;
  const label = t(key as LocaleKey);
  return label === key ? null : label;
};

export function settingsSectionLabel(id: AppSettingsSection): string {
  if (isAIPage(id)) return settingsPageLabel(id);
  const label = r5Label(id);
  if (label) return label;
  if (NEW_V10.has(id)) return newWord(NEW_LABELS[id]) ?? v10Word("section", id);
  return t(`settings.section.${WORDS_OF[id] ?? id}` as LocaleKey);
}

/** The sidebar's label for a page ("Tools" for webSearch, "Devices" for companion). */
export function settingsPageLabel(id: SettingsPage): string {
  if (isAIPage(id)) return t(`settings.ai.${id}`);
  const label = r5Label(id);
  if (label) return label;
  if (id === "overview") return t("projects.tabs.overview");
  if (NEW_V10.has(id)) return newWord(NEW_LABELS[id]) ?? v10Word("page", id);
  return t(`settings.page.${WORDS_OF[id] ?? id}` as LocaleKey);
}

export function settingsGroupLabel(group: AppSettingsGroup): string {
  if (group === "keys") return t("settings.ai.heading");
  const key = NEW_GROUP_NAMES[group];
  const label = key && t(key as LocaleKey);
  return label && label !== key ? label : t(`settings.menu.${group}` as LocaleKey);
}

/** One plain line under a page's title: what the page is for. */
export function settingsSectionNote(id: AppSettingsSection): string {
  if (isAIPage(id)) return t(`settings.ai.note.${id}` as LocaleKey);
  if (R5_NOTES.has(id)) return t(`settings.r5.note.${id}` as LocaleKey);
  const note = NEW_NOTES.has(id) ? newWord(`settings.names.note.${id}`) : null;
  if (note) return note;
  if (NEW_V10.has(id)) return v10Word("pageNote", id);
  return t(`settings.pageNote.${WORDS_OF[id] ?? id}` as LocaleKey);
}

/** One plain line for a group heading's tooltip. */
export function settingsGroupNote(group: AppSettingsGroup): string {
  return t((group === "help" ? "settings.r5.note.repair" : `settings.menuNote.${group}`) as LocaleKey);
}

export function settingsSectionGroup(id: AppSettingsSection): AppSettingsGroup {
  return SETTINGS_SECTIONS.find((entry) => entry.id === id)?.group ?? "top";
}

/** The sections this surface may see.
 *
 * `undefined` (the surface has not answered yet) withholds the desktop-only
 * ones. Neutral is the narrow side: showing an API key for one frame and then
 * hiding it has already disclosed it, and a section appearing a moment late on
 * the desktop costs nothing. */
export function sectionsForSurface<T extends Pick<SettingsSectionEntry, "id" | "desktopOnly">>(
  sections: readonly T[],
  desktop: boolean | undefined,
): T[] {
  return desktop === true ? [...sections] : sections.filter((entry) => !entry.desktopOnly);
}

/** Where Settings moves when the open section is not on offer, or null to
 * stay. While the surface has not answered, a desktop-only section is waited
 * on, not left: the Flux card's "Open Flux Router in Models" pressed in the
 * first moments landed on General for good (0.1.61 CI, flux-entrypoints). */
export function settingsSectionRedirect<T extends Pick<SettingsSectionEntry, "id" | "desktopOnly">>(
  sections: readonly T[],
  section: AppSettingsSection,
  desktop: boolean | undefined,
  visible: readonly T[],
  confirmed = desktop !== undefined,
): AppSettingsSection | null {
  if (visible.some((entry) => entry.id === section)) return null;
  // A fallback false after a failed ask is not a phone either (0.1.61 audit).
  if ((desktop === undefined || !confirmed) && sections.some((entry) => entry.id === section && entry.desktopOnly)) return null;
  return visible[0]?.id ?? null;
}
