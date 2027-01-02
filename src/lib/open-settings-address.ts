// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SETTINGS-UX-1011 S8: what opening a Settings address does. Loaded on the press, never with the first paint: it reads
// the Settings index (its words). An app entry opens the Settings window on its page and card, exactly as a search
// "Open" does (the modal opens the Advanced fold and highlights the card). A bot entry opens that bot's settings on the
// section, and the window highlights the row.
import type { Action } from "@/state/store";
import { BOT_SETTINGS_SECTIONS, type BotSettingsSection } from "@/components/bot-settings-sections";
import { SETTINGS_INDEX, type SettingsIndexEntry } from "./settings-index";
import type { SettingsAddress } from "./settings-address";
import type { AppSettingsSection } from "./settings-sections";
import { leaveBotPage } from "./settings-leave";
import { resolveSettingsCard } from "./settings-card-registry";
import { settingsMode, settingsModeRevision, setSettingsMode } from "./settings-mode";
import { lastBotSection } from "./last-bot-section";

let returnTo: { botId: string | null; section: BotSettingsSection; temporaryModeRevision?: number } | null = null;
let botLocation: { botId: string; section: BotSettingsSection } | null = null;
/** A pane replacement keeps the origin; leaving Settings drops it. No stored last-used bot is guessed. */
export function registerBotSettingsLocation(botId: string, section: BotSettingsSection): () => void {
  const location = { botId, section };
  botLocation = location;
  return () => {
    if (botLocation === location) botLocation = null;
    queueMicrotask(() => { if (!botLocation) clearBotSettingsReturn(); });
  };
}
/** The bot page on screen and its open section. */
export function botSettingsLocation(): { botId: string; section: BotSettingsSection } | null { return botLocation; }
export function hasBotSettingsReturn(): boolean { return returnTo !== null; }
export function clearBotSettingsReturn(): void { returnTo = null; }
/** Called only inside the pane's accepted leave guard. */
export function restoreBotSettingsReturn(dispatch: (action: Action) => void): boolean {
  const previous = returnTo;
  if (!previous) return false;
  returnTo = null;
  if (previous.temporaryModeRevision === settingsModeRevision()) setSettingsMode("simple");
  if (previous.botId) dispatch({ type: "toggleSettings", open: true, botId: previous.botId, intent: { section: previous.section } });
  else dispatch({ type: "toggleSettings", open: false });
  return true;
}

const BOT_SECTION_IDS = new Set<string>(BOT_SETTINGS_SECTIONS.map((section) => section.id));

export interface AddressContext {
  /** The bots the person can open, by id. */
  botIds: readonly string[];
  /** The bot in view, if any: the one whose settings are open, else the one in the chat. */
  selectedBotId: string | null;
}

/** The store actions an address turns into, or null when it cannot open (an unknown bot, or no bot in view). */
export function settingsAddressActions(address: SettingsAddress, context: AddressContext, index: readonly SettingsIndexEntry[] = SETTINGS_INDEX): Action[] | null {
  if (address.scope === "app") {
    const id = address.name ? `${address.section}.${address.name}` : null;
    const entry = id ? index.find((item) => item.scope === "app" && item.id === id) : undefined;
    if (entry && entry.scope === "app") return [{ type: "toggleAppSettings", open: true, section: entry.section, anchor: entry.anchor }];
    const card = resolveSettingsCard(id ?? address.section)
      ?? (address.name ? resolveSettingsCard(address.name) : undefined);
    if (card) return [{ type: "toggleAppSettings", open: true, section: card.section, anchor: card.anchor }];
    // A page, an old id, or a card that has since moved: its page (unknown lands on General, as everywhere else).
    return [{ type: "toggleAppSettings", open: true, section: address.section as AppSettingsSection }];
  }
  const botId = address.botId ?? context.selectedBotId;
  if (!botId || !context.botIds.includes(botId)) return null;
  if (!BOT_SECTION_IDS.has(address.section)) return null;
  const section = address.section as BotSettingsSection;
  const entry = address.name ? index.find((item) => item.scope === "bot" && item.id === `bot.${section}.${address.name}`) : undefined;
  // Opened by id: the chat behind stays the one the person was in, and nothing in the named bot's chat is marked read.
  return [{ type: "toggleSettings", open: true, botId, intent: { section, ...(entry ? { anchor: entry.anchor } : {}) } }];
}

/** Opens an address. False when it could not open, so the caller can say so. */
export function openSettingsAddress(address: SettingsAddress, context: AddressContext, dispatch: (action: Action) => void, explicitMode?: "advanced"): boolean {
  const actions = settingsAddressActions(address, context);
  if (!actions) return false;
  // One question for the whole open: a "No" on a bot page's unsaved edits leaves the chat and the window as they were.
  leaveBotPage(() => {
    const entry = address.scope === "bot" && address.name
      ? SETTINGS_INDEX.find(item => item.id === `bot.${address.section}.${address.name}`)
      : undefined;
    const returnBot = botLocation?.botId ?? context.selectedBotId;
    const changingBot = entry && address.scope === "bot" && address.botId && botLocation && address.botId !== botLocation.botId;
    const simple = settingsMode() === "simple";
    const remember = changingBot || (entry?.advanced && simple);
    if (explicitMode) setSettingsMode(explicitMode);
    if (remember) returnTo = {
      botId: returnBot,
      section: botLocation?.section ?? lastBotSection(BOT_SETTINGS_SECTIONS.map(item => item.id)) ?? BOT_SETTINGS_SECTIONS[0].id,
      ...(explicitMode && simple ? { temporaryModeRevision: settingsModeRevision() } : {}),
    };
    for (const action of actions) dispatch(action);
  });
  return true;
}
