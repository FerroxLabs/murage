// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the voice picker knows, without React: the list's order, its filters,
// the keyboard, and each row's preview. Kept pure so a node test can run it.
//
// The picker takes whatever list GET /api/tts/voices sends. Today that is
// the static FLUX_VOICES/XAI_VOICES/FLUX_ELEVEN_VOICES rows; if Flux ships its own voice list,
// the server can send that instead and nothing here changes. A row needs an
// id and a label; description, gender and accent are used when present.

import type { SpeechSnapshot } from "@/lib/tts";
import type { Bot, ConfigStatus } from "@/state/store";
import { botSettingsWord as word } from "./settings/bot-settings-words";
import { systemVoiceOffer } from "../../shared/system-voices";

export interface PickerVoice {
  /** The provider's id: what is stored on the bot and sent. */
  id: string;
  replaces?: string[];
  /** The name Murage shows. */
  label: string;
  /** "Warm, natural, American". */
  description?: string;
  gender?: "female" | "male" | "neutral";
  /** Where a list says it outright; otherwise read from the description. */
  accent?: string;
  provider?: "openai" | "grok" | "elevenlabs";
  /** A Voice Library voice not yet in the owner's own ElevenLabs account:
   *  picking it adds it there first (POST /api/tts/voices/add). */
  publicOwnerId?: string;
}

type VoiceConfig = ConfigStatus["tts"];
type BotVoice = Pick<Bot, "voiceProvider" | "voiceAssigned" | "voice">;

export function voiceAccount(bot: BotVoice, tts: VoiceConfig, platform: Parameters<typeof systemVoiceOffer>[0]) {
  const provider = bot.voiceProvider ?? tts?.provider;
  const hostedVia = tts?.routes?.speech ?? null;
  const xaiAvailable = Boolean(tts?.available?.xai);
  const offer = provider && systemVoiceOffer(platform, provider);
  const configured = provider === "flux" ? Boolean(hostedVia) : provider === "xai" ? xaiAvailable :
    provider === "system" ? offer?.available === true : Boolean(tts?.available?.elevenlabs ?? tts?.configured);
  return { provider, hostedVia, xaiAvailable, offer, configured };
}

export function voiceSelection(bot: BotVoice, provider: BotVoice["voiceProvider"], tts: VoiceConfig, voices: readonly PickerVoice[]) {
  const assigned = bot.voiceAssigned && provider === "flux" ? bot.voice : undefined;
  const saved = bot.voiceAssigned && provider !== "flux" ? "" : (bot.voice ?? "");
  const replacement = voices.find(voice => voice.replaces?.includes(saved || tts?.voice || ""));
  const selectedVoice = saved && replacement ? replacement.id : saved;
  const currentId = selectedVoice || (provider === tts?.provider ? replacement?.id || tts?.voice : undefined);
  const currentVoice = voices.find(voice => voice.id === currentId);
  return { assigned, saved, replacement, selectedVoice, currentVoice };
}

/** GET /api/tts/voices for a bot's service. Only an own ElevenLabs key
 *  searches on the server (its account and the Voice Library); every other
 *  list, Flux's included, is filtered here and never sends the search. */
export function voicesUrl(provider: string, opts: { botId?: string; recheck?: boolean; query?: string } = {}): string {
  const params = new URLSearchParams({ provider });
  if (provider === "flux" && opts.botId) params.set("botId", opts.botId);
  if (opts.recheck) params.set("recheck", "1");
  const query = opts.query?.trim().slice(0, 200);
  if (provider === "elevenlabs" && query) params.set("q", query);
  return `/api/tts/voices?${params.toString()}`;
}

/** The words the list is filtered by here: none when the server already
 *  searched, since a pasted share link or voice id matches no row's text. */
export function localQuery(query: string, searchedOnServer: boolean): string {
  return searchedOnServer ? "" : query;
}

/** Whether picking this row adds it to the owner's ElevenLabs account first. */
export function needsAdding(voice: PickerVoice | undefined): voice is PickerVoice & { publicOwnerId: string } {
  return Boolean(voice?.publicOwnerId);
}

/** How each voice source is named where one list mixes them. */
export const SOURCE_LABEL = { grok: "Grok", openai: "OpenAI", elevenlabs: "ElevenLabs (via Flux)" } as const;
export type VoiceSource = keyof typeof SOURCE_LABEL;
const SOURCES = ["grok", "openai", "elevenlabs"] as const;

/** What GET /api/tts/voices says about Flux's ElevenLabs voices on this key
 *  (server/tts/index.ts fluxElevenStatus). */
export type FluxElevenStatus = "on" | "notOnKey" | "locked" | "unchecked" | "none";
/** The line under the picker when the ElevenLabs voices are not in the list,
 *  each saying what to do; "Check again" follows it. */
export const FLUX_ELEVEN_NOTE: Partial<Record<FluxElevenStatus, string>> = {
  notOnKey: "ElevenLabs voices aren't available on this Flux key, so they're not in this list. A Flux key that includes them adds them here.",
  locked: "ElevenLabs voices are locked on this Flux account, so they're not in this list. Once Flux has voice switched on for the account, check again.",
  unchecked: "Couldn't check which ElevenLabs voices this Flux key can use, so they're not in this list yet.",
};

export type GenderFilter = "all" | "female" | "male" | "neutral";
export interface VoiceFilter {
  query: string;
  gender: GenderFilter;
  /** "all", or one of pickerFilters().accents */
  accent: string;
  /** "all" (or left out), or one of pickerFilters().sources */
  source?: "all" | VoiceSource;
}

const GENDERS = ["female", "male", "neutral"] as const;
/** Accents the approved descriptions end with. A server list can name others
 *  through `accent`. */
const KNOWN_ACCENTS = new Set(["American", "British", "Australian", "Irish", "Scottish", "Indian", "Canadian", "South African", "New Zealand"]);

/** Grok voices first (they are what a bot starts with), then OpenAI's, then
 *  ElevenLabs', each source kept together; alphabetical by the name Murage
 *  shows within each. */
export function sortVoices<T extends PickerVoice>(voices: T[]): T[] {
  const rank = (v: PickerVoice) => (v.provider === "grok" ? 0 : v.provider === "elevenlabs" ? 2 : 1);
  return [...voices].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
}

export function voiceAccent(voice: PickerVoice): string | undefined {
  if (voice.accent) return voice.accent;
  const last = voice.description?.split(",").at(-1)?.trim();
  return last && KNOWN_ACCENTS.has(last) ? last : undefined;
}

/** The filters worth showing for this list: a gender filter only when the
 *  list says genders, an accent filter only when there are two or more, a
 *  source filter only when the list mixes sources. */
export function pickerFilters(voices: PickerVoice[]): { genders: Array<(typeof GENDERS)[number]>; accents: string[]; sources: VoiceSource[] } {
  const genders = GENDERS.filter((g) => voices.some((v) => v.gender === g));
  const accents = [...new Set(voices.map(voiceAccent).filter((a): a is string => Boolean(a)))].sort();
  const sources = SOURCES.filter((s) => voices.some((v) => v.provider === s));
  return { genders, accents: accents.length > 1 ? accents : [], sources: sources.length > 1 ? sources : [] };
}

export function filterVoices<T extends PickerVoice>(voices: T[], filter: VoiceFilter): T[] {
  const words = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
  return voices.filter((v) => {
    if (filter.gender !== "all" && v.gender !== filter.gender) return false;
    if (filter.accent !== "all" && voiceAccent(v) !== filter.accent) return false;
    if (filter.source && filter.source !== "all" && v.provider !== filter.source) return false;
    if (!words.length) return true;
    const text = `${v.label} ${v.description ?? ""} ${v.id}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

const PAGE = 8;

/** Where a key moves the active row, or null when the key is not a move. */
export function listKey(key: string, active: number, count: number): number | null {
  if (count <= 0) return null;
  const last = count - 1;
  const clamp = (n: number) => Math.max(0, Math.min(last, n));
  switch (key) {
    case "ArrowDown":
      return active < 0 ? 0 : clamp(active + 1);
    case "ArrowUp":
      return active < 0 ? last : clamp(active - 1);
    case "Home":
      return 0;
    case "End":
      return last;
    case "PageDown":
      return clamp(Math.max(active, 0) + PAGE);
    case "PageUp":
      return clamp(active - PAGE);
    default:
      return null;
  }
}

/** The row whose name starts with what was typed, searching on from `from`
 *  and wrapping. Typing one letter again moves on to the next name with it;
 *  a longer prefix stays put while the current name still fits. -1: none. */
export function typeAhead(voices: PickerVoice[], typed: string, from: number): number {
  const text = typed.toLowerCase();
  if (!text || !voices.length) return -1;
  const repeat = [...text].every((c) => c === text[0]);
  const prefix = repeat ? text[0]! : text;
  const start = repeat ? from + 1 : Math.max(from, 0);
  for (let step = 0; step < voices.length; step += 1) {
    const i = (((start + step) % voices.length) + voices.length) % voices.length;
    if (voices[i]!.label.toLowerCase().startsWith(prefix)) return i;
  }
  return -1;
}

/** Each voice of each bot is its own preview, so a row can tell whether the
 *  speaker is playing it. The speaker plays one thing at a time. */
export function previewMessageId(botId: string, voiceId: string): string {
  return `voice-preview:${botId}:${voiceId || "default"}`;
}

/** Whether the speaker's message is one of this bot's voice previews. */
export function isVoicePreview(messageId: string | undefined, botId: string): boolean {
  return Boolean(messageId?.startsWith(`voice-preview:${botId}:`));
}

export type RowPreviewState = "idle" | "loading" | "playing" | "error";

export function rowPreview(speech: SpeechSnapshot, messageId: string): { state: RowPreviewState; error?: string } {
  if (speech.messageId !== messageId) return { state: "idle" };
  if (speech.status === "preparing") return { state: "loading" };
  if (speech.status === "speaking") return { state: "playing" };
  return speech.error ? { state: "error", error: speech.error } : { state: "idle" };
}

export function previewButton(state: RowPreviewState, name: string): { text: string; label: string } {
  const action = state === "loading" ? "Loading" : state === "playing" ? "Stop" : "Play";
  return { text: word(`voicePreview${action}Text`), label: word(`voicePreview${action}`, { name }) };
}

/** Marks the voice the app gave a bot on its own, so the owner can tell it
 *  from one they picked. Other rows pass through unchanged. */
export function markAssigned<T extends PickerVoice>(voices: T[], assignedId: string | undefined): T[] {
  if (!assignedId) return voices;
  return voices.map((v) => (v.id === assignedId ? { ...v, description: v.description ? `Default. ${v.description}` : "Default" } : v));
}
