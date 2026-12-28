import { PHONE_COPY } from "../shared/phone-copy.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// What the menu bar / system tray menu shows (electron/background-lifecycle.mjs).
//
// Read-only. The menu answers an approval through the SAME route and checks
// as the app's own buttons (/api/threads/:id/respond); this module only
// decides which cards are simple enough to answer from a one-line menu item.
// Everything else gets "Open" and is answered on the full card.
import type { InboxItem, InboxPage } from "../shared/inbox.ts";
import { FOLDER_TRUST_PROCESS_NAME } from "../shared/folder-trust.ts";
import { isQuestionCard } from "../shared/questions.ts";
import { looksDestructive, looksSensitive } from "./auto-approve.ts";
import { isStopLineKey } from "./stop-line.ts";
import type { BotRecord, Message } from "./store.ts";
import { closedOutsideMap, outsideDisplay, outsideOkMap, type OutsideOkMap } from "./desktop-attention.ts";

/** How many waiting items the menu lists before "See all in Inbox". */
export const TRAY_ITEM_LIMIT = 5;
/** Longer summaries are never approved from a menu: the owner would be
 * saying yes to words the menu could not show. */
export const TRAY_QUICK_SUMMARY_MAX = 240;
const BOT_LIMIT = 15;

type Card = NonNullable<Message["card"]>;

export interface TrayItem {
  /** Inbox item id, stable for dedupe. */
  id: string;
  botId?: string;
  botName: string;
  summary: string;
  threadId: string;
  messageId: string;
  requestId?: string;
  reconnectIncidentId?: string;
  /** Allow once / Deny may be offered from the menu. */
  quick: boolean;
  /** The card as an outside surface shows it (bot, what it wants, the FULL detail); absent when previews are off or nothing is waiting. */
  display?: { botName: string; title: string; willRun: string };
  /** Per outside surface: may Allow, Deny and Reply be offered there (the whole detail fits, previews on). Every entry false when previews are off. */
  outsideOk: OutsideOkMap;
  /** approvalDigestSync of the live card, for the outside answer to quote back. */
  digest?: string;
}
export interface TrayWorking { botId: string; botName: string; threadId: string; doing: string; startedAt?: number }
/** The bot and job behind a finished-job receipt (MAIN-RULING r195 (5)); title is "" for a bot's own chat. Never with previews off. */
export interface TrayFinished { threadId: string; botId: string; botName: string; title: string }
type TrayAvatar = Pick<BotRecord, "color" | "mascotBody" | "mascotProp" | "avatarUrl" | "avatarCrop" | "avatarZoom" | "avatarFocusX" | "avatarFocusY">;
export interface TrayBot {
  id: string; name: string; chief: boolean;
  needsYouCount?: number; problem?: "sign-in" | "no-signal" | "stopped" | null; avatar?: TrayAvatar;
}
export interface TraySummary {
  /** The sidebar badge's "Needs you" number: the Inbox's decisions (approvals,
   * questions, connections and the rest) plus the engines nobody is signed in
   * to, which have no Inbox row and are folded in by the renderer
   * (src/lib/signed-out-engines.ts). `items` lists the Inbox rows only. */
  needsYou: number;
  items: TrayItem[];
  working: TrayWorking[];
  bots: TrayBot[];
  moreBots: boolean;
  finished?: TrayFinished;
}

/** An ordinary tool approval, and only that. Stop-line cards (deleting
 * outside its folder, paying, messaging someone new or in public), anything
 * touching keys or secrets, destructive commands, local-computer control,
 * questions, folder trust, routine and skill proposals and anything held by
 * a guard stay on the full card, where the owner sees all of it. */
export function trayQuickAnswer(card: Card | undefined, context: { stopHit?: boolean } = {}): boolean {
  if (!card?.requestId || !card.tool || card.held === PHONE_COPY.notOnScreen || card.answered || card.dismissed || card.expired) return false;
  if (isQuestionCard(card) || card.folderTrust || card.routineRequest || card.skillRequest || card.intake || card.setup) return false;
  if (context.stopHit || card.taskAllowKey || (card.allowKey && isStopLineKey(card.allowKey))) return false;
  if (card.approvalScope) return false;
  // the owner cannot see all of a cut tool input here, so no one-tap Allow
  if (card.toolInputTruncated) return false;
  const summary = card.summary ?? card.subtitle ?? "";
  if (!summary.trim() || summary.length > TRAY_QUICK_SUMMARY_MAX) return false;
  const text = `${card.tool}\n${summary}`;
  if (looksSensitive(text) || looksDestructive(text)) return false;
  return true;
}

const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

export interface TraySummaryDeps {
  page: Pick<InboxPage, "decisions" | "items" | "snoozedOwed">;
  bots: readonly BotRecord[];
  chiefId?: string;
  /** One message by id, and the newest tool line of a turn: what the tray
   * reads, each without the thread's history (Store.messageById, scanNewest).
   * A caller holding whole transcripts may give `messagesFor` instead. */
  message?(threadId: string, messageId: string): Message | undefined;
  newestActivity?(threadId: string, startedAt: number | undefined): Message | undefined;
  messagesFor?(threadId: string): readonly Message[];
  stopHit(threadId: string, requestId: string): boolean;
  /** Engines present and signed out of, as the sidebar counts them: none
   * while the first run owns the main view. */
  signedOutEngines?: number;
  /** "What shows outside the app" (notifications.previewContent). false: no card text leaves this module and nothing is answerable outside. Default true. */
  previewContent?: boolean;
  /** The digest of a live card (approvalDigestSync), computed with no await. */
  digest?(threadId: string, requestId: string, card: Card): string;
  /** Items to list (default TRAY_ITEM_LIMIT; the attention read asks for up to 50). */
  itemLimit?: number;
  connectorItems?: TrayItem[];
  /** Bots the desktop's floating surfaces show (the pinned bot and the edge dock picks): listed even past BOT_LIMIT. */
  includeBots?: readonly string[];
  /** A finished job's thread: the pill's receipt names its bot and job. */
  finishedThread?: string;
  /** Present only for the floating roster. Counts are read before menu pagination. */
  floatDecisions?: ReadonlyMap<string, number>;
}

export const PREVIEWS_OFF_SUMMARY = "Your attention is needed.";
export const PREVIEWS_OFF_NAME = "Murage";
export const PREVIEWS_OFF_DOING = "Working";

export function traySummary(deps: TraySummaryDeps): TraySummary {
  const previews = deps.previewContent !== false;
  const botById = new Map(deps.bots.map(bot => [bot.id, bot]));
  const items = deps.page.items.slice(0, deps.itemLimit ?? TRAY_ITEM_LIMIT).map((item: InboxItem): TrayItem => {
    const message = item.kind !== "request" ? undefined
      : deps.message ? deps.message(item.link.threadId, item.link.messageId)
      : deps.messagesFor?.(item.link.threadId).find(entry => entry.id === item.link.messageId);
    const card = message?.card;
    const botId = message?.from?.botId ?? item.botId;
    const botName = (botId ? botById.get(botId)?.name : undefined) ?? item.sourceLabel.split(" · ")[0]?.trim() ?? "Murage";
    const stopHit = card?.requestId ? deps.stopHit(item.link.threadId, card.requestId) : false;
    const quick = previews && trayQuickAnswer(card, { stopHit });
    const display = previews ? outsideDisplay(card, botName) : null;
    const digest = previews && card?.requestId && deps.digest ? deps.digest(item.link.threadId, card.requestId, card) : undefined;
    return {
      id: item.id, ...(botId ? { botId } : {}), botName: previews ? botName : PREVIEWS_OFF_NAME,
      summary: previews ? card?.held === PHONE_COPY.notOnScreen ? card.held : oneLine(card?.summary || card?.subtitle || item.summary || item.title) : PREVIEWS_OFF_SUMMARY,
      threadId: item.link.threadId, messageId: item.link.messageId,
      ...(card?.requestId ? { requestId: card.requestId } : {}), quick,
      ...(display ? { display } : {}),
      outsideOk: previews ? outsideOkMap(card, { stopHit, botName }) : closedOutsideMap(),
      ...(digest ? { digest } : {}),
    };
  });
  const working: TrayWorking[] = [];
  for (const bot of deps.bots) {
    if (bot.hidden) continue;
    const tasks = new Map((bot.tasks ?? []).map(task => [task.threadId, task]));
    const threads = new Set([bot.threadId, ...tasks.keys()]);
    for (const threadId of threads) {
      const task = tasks.get(threadId);
      const activity = task?.activity ?? (threadId === bot.threadId ? bot.activity : undefined);
      const busy = task ? task.busy : bot.busy;
      // waiting on the owner is "Needs you", not working
      if (!busy || activity === "waiting-on-you" || activity === "idle" || activity === "dead") continue;
      const startedAt = task?.turnStartedAt;
      const last = deps.newestActivity ? deps.newestActivity(threadId, startedAt)
        : deps.messagesFor?.(threadId).findLast(message => message.kind === "activity" && message.tool && message.tool.name !== FOLDER_TRUST_PROCESS_NAME && (!startedAt || message.at >= startedAt));
      const doing = oneLine(last?.tool?.spoken ?? last?.tool?.summary ?? (task?.title && task.title !== "New task" ? task.title : "") ?? "") || "Working";
      working.push({ botId: bot.id, botName: previews ? bot.name : PREVIEWS_OFF_NAME, threadId, doing: previews ? doing : PREVIEWS_OFF_DOING, ...(startedAt ? { startedAt } : {}) });
    }
  }
  const visible = deps.bots.filter(bot => !bot.hidden);
  const chief = visible.find(bot => bot.id === deps.chiefId);
  const finishedBy = previews && deps.finishedThread
    ? visible.find(bot => bot.threadId === deps.finishedThread || (bot.tasks ?? []).some(task => task.threadId === deps.finishedThread)) : undefined;
  const finishedTask = finishedBy?.tasks?.find(task => task.threadId === deps.finishedThread);
  const finishedTitle = finishedTask?.title && finishedTask.title !== "New task" ? oneLine(finishedTask.title) : "";
  const others = visible.filter(bot => bot !== chief).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  const ordered = [...(chief ? [chief] : []), ...others];
  const reconnects = new Map<string, number>();
  for (const item of deps.connectorItems ?? []) {
    if (item.botId) reconnects.set(item.botId, (reconnects.get(item.botId) ?? 0) + 1);
  }
  return {
    // Snoozed is not answered (UX L2B): the menu bar adds snoozed owed items back, as the sidebar badge does.
    needsYou: (deps.connectorItems?.length ?? 0) + deps.page.decisions + Math.max(0, deps.page.snoozedOwed ?? 0) + Math.max(0, deps.signedOutEngines ?? 0),
    items: [...(deps.connectorItems ?? []), ...items].slice(0, deps.itemLimit ?? TRAY_ITEM_LIMIT),
    working,
    bots: [...ordered.slice(0, BOT_LIMIT), ...ordered.slice(BOT_LIMIT).filter(bot => deps.includeBots?.includes(bot.id))].map(bot => {
      const { id, name, activity, color, mascotBody, mascotProp, avatarUrl, avatarCrop, avatarZoom, avatarFocusX, avatarFocusY } = bot;
      const row = { id, name: previews ? name : PREVIEWS_OFF_NAME, chief: bot === chief };
      if (!deps.floatDecisions) return row;
      const reconnectCount = reconnects.get(id) ?? 0;
      return { ...row, needsYouCount: (deps.floatDecisions.get(id) ?? 0) + reconnectCount,
        problem: reconnectCount > 0 ? "sign-in" : activity === "no-signal" ? "no-signal" : activity === "dead" ? "stopped" : null,
        ...(previews ? { avatar: { color, mascotBody, mascotProp, avatarUrl, avatarCrop, avatarZoom, avatarFocusX, avatarFocusY } } : {}) };
    }),
    moreBots: ordered.length > BOT_LIMIT,
    ...(finishedBy && deps.finishedThread ? { finished: { threadId: deps.finishedThread, botId: finishedBy.id, botName: finishedBy.name, title: finishedTitle } } : {}),
  };
}
