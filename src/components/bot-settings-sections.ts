import { botRole, BOT_ROLE_TITLE, type BotRole, type RoleBot } from "@/lib/bot-role";
import { newSettingsNames } from "@/lib/settings-new-pages";
import { sw } from "@/lib/settings-words";

export const BOT_SETTINGS_SECTIONS = [
  // Sean 11-20 v4 decision 1: "What it can reach" is the first page in each bot's settings (and where a bot opens).
  { id: "access", label: "What it can reach", keywords: "access computer browser connected apps accounts working folder workspace cloud sites published website online take down" },
  { id: "email", label: "Email", keywords: "email address inbox mail trusted contacts never email activity pause sending" },
  { id: "overview", label: "Overview", keywords: "profile role chief leader individual imported team setup files bots make summary preview" },
  { id: "identity", label: "Identity & instructions", keywords: "appearance avatar image picture photo upload shape mascot expression color flux generate name title description personality persona job" },
  { id: "shapes", label: "What shapes this bot", keywords: "what it reads house rules team brief guide prompt system instructions order locked" },
  { id: "skills", label: "Skills", keywords: "library learned tools knowledge skill enable review" },
  { id: "learning", label: "Learning", keywords: "learn lessons feedback nudge teach undo suggestions" },
  { id: "memory", label: "Memory", keywords: "notebook managed recall sources notes" },
  { id: "routines", label: "Routines", keywords: "schedule calendar automation recurring" },
  { id: "teams", label: "Teams", keywords: "shared team sharing copy client general notes" },
  { id: "model", label: "Model", keywords: "provider engine effort selection default" },
  { id: "permissions", label: "Permissions", keywords: "auto approval review safety contacting peers full access ask telegram slack discord setup images image generation" },
  { id: "voice", label: "Voice & alerts", keywords: "speech notifications sound speak replies calls call phone ring" },
  { id: "history", label: "History", keywords: "tasks conversations threads" },
  { id: "usage", label: "Usage", keywords: "cost tokens turns billing spend" },
] as const;
/** The row that carries the "new things learned" count: the Learning screen, where what the bot learned is read, edited and undone. */
export const LEARNING_BADGE_SECTION: BotSettingsSection = "learning";
export type BotSettingsSection = typeof BOT_SETTINGS_SECTIONS[number]["id"];

/** The bot's list on the full Settings page, in four groups (settings-page-2 DESIGN.md section 2). Ids and where a bot opens
 *  (BOT_SETTINGS_SECTIONS[0]) are the same; who sees a section is the caller's rule, as in the plain list. */
export const BOT_SETTINGS_GROUPS = [
  { id: "who", sections: ["overview", "identity", "voice", "shapes"] },
  { id: "uses", sections: ["access", "model", "permissions", "email"] },
  { id: "knows", sections: ["skills", "learning", "memory"] },
  { id: "work", sections: ["routines", "teams", "history", "usage"] },
] as const satisfies ReadonlyArray<{ id: string; sections: readonly BotSettingsSection[] }>;
export type BotSettingsGroup = typeof BOT_SETTINGS_GROUPS[number]["id"];

/** Where the new name of a section is kept: a word the app already has, or one of the Settings pack's. */
const NEW_NAMES: Readonly<Record<BotSettingsSection, string>> = {
  overview: "projects.tabs.overview", model: "settings.bot.model.title", skills: "settings.section.skills", memory: "settings.section.memory",
  routines: "nav.routines", history: "projects.sheet.history", usage: "settings.section.usage",
  access: "settings.names.bot.access", permissions: "settings.names.bot.permissions", email: "settings.names.bot.email", identity: "settings.names.bot.identity",
  voice: "settings.names.bot.voice", shapes: "settings.names.bot.shapes", learning: "settings.names.bot.learning", teams: "settings.names.bot.teams",
};
/** A section's new name, or null while the new names are not shown or the pack that holds it has not loaded. */
function newName(section: BotSettingsSection, bot: string): string | null {
  if (!newSettingsNames()) return null;
  const key = NEW_NAMES[section], name = sw(key, { bot });
  return name === key ? null : name;
}

/** The heading of one group in this bot's list. */
export const botSettingsGroupLabel = (group: BotSettingsGroup, botName: string): string => sw(`settings.names.botGroup.${group}`, { bot: botName });
/** A section's name in this bot's window: "What shapes" names the bot, and so do the new names. */
export function botSettingsSectionLabel(section: typeof BOT_SETTINGS_SECTIONS[number], botName: string): string {
  return newName(section.id, botName) ?? (section.id === "shapes" ? `What shapes ${botName}` : section.label);
}
/** What finds a section by name: the name it has always had, and the new one while that is shown. */
export function botSettingsSectionWords(section: typeof BOT_SETTINGS_SECTIONS[number]): string {
  const name = newName(section.id, "")?.replace(/\s+/g, " ").trim();
  return !name || name === section.label ? section.label : `${section.label} ${name}`;
}
/** Sections that read or change desktop-only routes: not offered elsewhere. */
export const DESKTOP_ONLY_BOT_SETTINGS: ReadonlySet<BotSettingsSection> = new Set(["shapes", "teams", "learning"]);
/** Sections that depend on a server feature: `email` on bot email's status route (dark launch). They are always listed
 *  (SETTINGS-UX-1011 S1); while the feature is off the row is marked "Off" and the section body renders its stub. */
export const GATED_BOT_SETTINGS: ReadonlySet<BotSettingsSection> = new Set(["email"]);
/** The mark a gated row carries while its feature is not on; null while on or still checking. */
export const GATED_ROW_MARK = "Off";
export function filterBotSettingsSections(query: string) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return BOT_SETTINGS_SECTIONS.filter(section => words.every(word => `${botSettingsSectionWords(section)} ${section.keywords}`.toLowerCase().includes(word)));
}
export const settingsRoleLabel = (role: string) => BOT_ROLE_TITLE[role as BotRole] ?? BOT_ROLE_TITLE.member;
/** The role this bot holds right now. `botRole()` is the one reader of the
 *  three org-chart fields; an imported package's `sourceRole` is metadata
 *  about where the bot came from and never decides leadership. */
export function activeSettingsRole(bot: RoleBot): BotRole {
  return botRole(bot);
}
