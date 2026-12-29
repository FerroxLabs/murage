// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The words and rules of the memory panel (design memory-files-2 sections 2 and 5). Pure: nothing here renders or fetches.
import { memoryRecordOriginLabel, memoryRecordText } from "@/components/MemoryReview";
import type { MemoryStatus } from "@/components/MemorySettings";
import type { LocaleKey } from "@/locales";
import type { MemoryListRow } from "../../shared/memory";
import { localeCode, t } from "./i18n";
import { ceilingState, learnAsWeTalk } from "./memory-learning";
import { rememberedOrigin } from "../../shared/learn-about-me/origin";

/** What the list on screen was asked for. `state` "" is current memories, or everything but forgotten with All details on.
 * `from` "" is all of the bot's memory, "chat" the open chat, anything else a scope id. */
export interface PanelFilters { view?: "important" | "recent"; query: string; state: string; from: string; details: boolean }
export const PLAIN: PanelFilters = { query: "", state: "", from: "", details: false };
export const PANEL_STATES = ["candidate", "active", "archived", "superseded", "deleted"] as const;
/** The kinds the plain list covers (server/memory/owner-list.ts OWNER_DEFAULT_KINDS). */
const PLAIN_KINDS: ReadonlySet<string> = new Set(["fact", "self-trait", "relation", "commitment", "concern"]);
/** Working notes: everything the screen may list that is not a plain memory (OWNER_LIST_KINDS). */
export const NOTE_KINDS = ["checkpoint", "episode", "evidence"] as const;
export const isPlainKind = (kind: string) => PLAIN_KINDS.has(kind);

/** The plain list with nothing narrowed: pinned ones first, then by time, under their headings. */
export const isGrouped = (filters: PanelFilters) => !filters.details && !filters.view && !filters.state && !filters.from && !filters.query.trim();

export function panelListAction(filters: PanelFilters, botId: string | undefined, threadId: string | undefined, cursor?: string): Record<string, unknown> & { action: string } {
  const query = filters.query.trim();
  return {
    action: "list",
    ...(query ? { query } : {}),
    ...(filters.from === "chat" ? (threadId ? { threadId } : {}) : filters.from ? { scopeId: filters.from } : {}),
    ...(filters.state ? { state: filters.state } : {}),
    ...(botId ? { botId } : {}),
    ...(cursor ? { cursor } : {}),
    ...(filters.details ? { view: "search" } : filters.view ? { view: filters.view } : isGrouped(filters) ? { pinnedFirst: true } : {}),
  };
}

const STATE_WORDS: Record<string, LocaleKey> = { important: "memorySettings.important", recent: "memorySettings.recent", candidate: "memoryPanel.stateWaiting", active: "memoryPanel.stateCurrent", archived: "memoryPanel.stateAway", superseded: "memoryPanel.stateReplaced", deleted: "memoryPanel.stateForgotten" };
export const panelState = (state: string) => t(STATE_WORDS[state] ?? "memoryReview.saved");
/** A current memory whose time is over is not recalled any more (server/memory/readable.ts): it reads as Past. */
export const isPast = (record: Pick<MemoryListRow, "state" | "kind" | "validTo">, now = Date.now()) => record.state === "active" && record.kind !== "checkpoint" && record.validTo !== null && record.validTo <= now;

export const keptAt = (record: Pick<MemoryListRow, "createdAt" | "validFrom">) => record.createdAt ?? record.validFrom;
const dayStart = (at: number) => { const day = new Date(at); day.setHours(0, 0, 0, 0); return day.getTime(); };
export function whenGroup(at: number, now = Date.now()): "today" | "week" | "older" {
  const today = dayStart(now);
  if (at >= today) return "today";
  const week = new Date(today); week.setDate(week.getDate() - 6);
  return at >= week.getTime() ? "week" : "older";
}
/** The time beside a quote: "today 14:06", or the date and the time. Nothing when the source has none. */
export function quoteWhen(at: number | string | undefined, now = Date.now()): string {
  const time = typeof at === "string" ? Date.parse(at) : at;
  if (time === undefined || !Number.isFinite(time)) return "";
  const date = new Date(time), clock = date.toLocaleTimeString(localeCode(), { hour: "2-digit", minute: "2-digit" });
  return whenGroup(time, now) === "today" && time <= now ? t("memoryPanel.todayAt", { time: clock }) : `${date.toLocaleDateString(localeCode(), { day: "numeric", month: "short", ...(date.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) })}, ${clock}`;
}
export interface RowGroup { id: "pinned" | "today" | "week" | "older"; rows: MemoryListRow[] }
/** Pinned on top, then Today, This week and Older. The order inside a group is the server's. */
export function groupRows(rows: readonly MemoryListRow[], now = Date.now()): RowGroup[] {
  const groups: RowGroup[] = [{ id: "pinned", rows: [] }, { id: "today", rows: [] }, { id: "week", rows: [] }, { id: "older", rows: [] }];
  for (const row of rows) groups.find(group => group.id === (row.ownerPinned ? "pinned" : whenGroup(keptAt(row), now)))!.rows.push(row);
  return groups.filter(group => group.rows.length);
}
/** "2 min ago", then the time today, the weekday this week, and the date before that. */
export function whenWords(at: number, now = Date.now()): string {
  const locale = localeCode(), group = whenGroup(at, now), minutes = Math.floor((now - at) / 60_000);
  if (minutes >= 0 && minutes < 60) {
    const ago = new Intl.RelativeTimeFormat(locale, { numeric: "auto", style: "short" }).format(-minutes, "minute");
    return minutes === 0 ? t("memoryPanel.justNow") : ago.replace("min. ago", "min ago");
  }
  const date = new Date(at);
  if (group === "today") return date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (group === "week") return date.toLocaleDateString(locale, { weekday: "long" });
  return date.toLocaleDateString(locale, { day: "numeric", month: "short", ...(date.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
}

/** Who a memory rests on. A bot's own conclusion names the bot when the row says whose memory it is. */
export function originWords(record: MemoryListRow): string {
  if (record.assertion === "assistant-inference" && !record.droppedFrom && record.kind !== "source" && record.bot?.name && !rememberedOrigin(record.id)) return t("memoryPanel.workedOut", { name: record.bot.name });
  return memoryRecordOriginLabel(record);
}
export const rowText = (record: Pick<MemoryListRow, "state" | "text">) => record.text ? memoryRecordText(record) : t(record.state === "superseded" ? "memoryPanel.waiting.dropped" : "memoryPanel.stateForgotten");
/** The second line of a row. `kept` is where it is stored, shown with All details on. */
export function rowMeta(record: MemoryListRow, options: { details: boolean; kept?: string; now?: number }): string {
  const at = keptAt(record), when = whenWords(at, options.now);
  if (!record.text) return when;
  const state = isPast(record, options.now) ? t("memoryReview.statePast") : panelState(record.state);
  if (options.details) return [isPlainKind(record.kind) || record.kind === "source" ? "" : t("memoryPanel.workingNote"), state, originWords(record), options.kept ?? "", when].filter(Boolean).join(" · ");
  return [state === panelState("active") ? "" : state, originWords(record), record.chat?.name ?? "", when].filter(Boolean).join(" · ");
}

/** The words of a search, marked where a row holds them. */
export function marked(text: string, query: string): Array<{ text: string; hit: boolean }> {
  const terms = [...new Set(query.match(/[\p{L}\p{N}_-]+/gu) ?? [])].sort((a, b) => b.length - a.length);
  if (!terms.length) return [{ text, hit: false }];
  const pattern = new RegExp(`(${terms.map(term => term.replace(/[-\\^$*+?.()|[\]{}]/g, "\\$&")).join("|")})`, "giu");
  return text.split(pattern).map((part, index) => ({ text: part, hit: index % 2 === 1 })).filter(part => part.text);
}

/** The foot line: what is true of learning now. No line when the server does not say. */
export function learningLine(status: MemoryStatus, botId: string | undefined, name: string): string | null {
  if (status.mode === "off") return t("memoryPanel.off.title");
  const learning = status.learning;
  if (status.mode === "paused" || (botId && learning?.settings.botsPaused.includes(botId))) return t("memoryPanel.foot.paused", { name });
  if (status.capture === undefined || !learning) return null;
  const open = status.capture === "on" && !status.held && learnAsWeTalk(learning.settings).on && learning.settings.learnFrom.chats && learning.connection.source !== "none" && ceilingState(learning.ceiling) === "open";
  return t(open ? "memoryPanel.foot.learns" : "memoryPanel.foot.notNow", { name });
}

const DETAILS_KEY = "murage-memory-all-details";
/** All details is remembered for this window only. */
export function readDetails(): boolean { try { return window.sessionStorage.getItem(DETAILS_KEY) === "1"; } catch { return false; } }
export function writeDetails(on: boolean): void { try { window.sessionStorage.setItem(DETAILS_KEY, on ? "1" : "0"); } catch { /* storage blocked: the switch still works */ } }
