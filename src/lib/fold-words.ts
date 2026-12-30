// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// UX-TRUST-MOMENTS-1012 1.1 and 1.3: the card's verb, and the fold's rows in
// words. The rows themselves come from `foldScopes` (shared/fold-scopes.ts),
// which the server's save routes call too; this only says them.
import { foldScopes, type CardClass, type FoldScope, type FoldTarget } from "../../shared/fold-scopes";
import { actionGrantWords } from "../../shared/app-action-words";
import { isCommandTool } from "../../shared/grant-tool-names";
import type { RoutineGrantOffer } from "../../shared/approval-grant-request";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";

export type CardVerb = "allow" | "send" | "reply" | "pay" | "delete" | "run" | "post" | "ask" | "open";

/** The card fields the fold and the verb read (a subset of the stored card). */
export interface FoldCard {
  tool?: string;
  cardClass?: CardClass;
  allowKey?: string;
  allowKeys?: string[];
  exactAllowKey?: string;
  taskAllowKey?: string;
  routineAllowKey?: string;
  routineId?: string;
  grantRequest?: { routine?: RoutineGrantOffer };
}

/** The rows this card's fold shows, read top down (empty: no caret, no link). */
export function cardFoldRows(card: FoldCard | undefined): FoldScope[] {
  if (!card) return [];
  return foldScopes(card.cardClass, {
    allowKey: card.allowKey,
    allowKeys: card.allowKeys,
    exactAllowKey: card.exactAllowKey,
    taskAllowKey: card.taskAllowKey,
    routineAllowKey: card.routineAllowKey,
    routineId: card.routineId,
    routineOffer: card.grantRequest?.routine,
  });
}

const SEND_ACTION = /^app-action:[A-Z0-9_]*_(?:SEND|SEND_EMAIL|SEND_MESSAGE|POST_MESSAGE)(?:_[A-Z0-9_]+)?$/;
const REPLY_ACTION = /^app-action:[A-Z0-9_]*REPLY/;
const OPEN_TOOL = /^(?:WebFetch|fetch|open_url|browse)$/i;
const ASK_TOOL = /^(?:ask_bot|delegate|handoff)$|__ask_bot$/i;

/** The card says Murage could not read what it asks about: the always-ask reader's `unreadable` hold (stamped on the
 *  class as `unreadable` or `unreadable-held`), or a stop the stop line filed without reading the call. */
function cardUnread(cardClass: CardClass | undefined): boolean {
  if (!cardClass) return false;
  if (cardClass.stop?.unread === true) return true;
  return cardClass.reason === "always-ask" && (cardClass.rule === "unreadable" || cardClass.rule === "unreadable-held");
}

/** 1.1: the verb from the engine's call. Unknown is "allow" (Allow once). */
export function cardVerb(card: FoldCard | undefined): CardVerb {
  if (!card) return "allow";
  const stop = card.cardClass?.stop;
  // The verb says what Murage positively found. A card whose own line says Murage could not read the command (the
  // reader gave up: `unreadable`, or the stop line held a call it could not read) found no delete, payment or send,
  // so it never offers "Delete": it falls through to the tool's own verb (Run for a command, else Allow once).
  const unread = cardUnread(card.cardClass);
  if (stop && !unread) return stop.kind === "pay" ? "pay" : stop.kind === "delete" ? "delete" : stop.public ? "post" : "send";
  // a card from an older build: its stop key still names the kind
  const stopKey = unread ? undefined : [card.taskAllowKey, card.allowKey].find((key) => key?.startsWith("stop:"));
  if (stopKey) {
    if (stopKey.startsWith("stop:pay:")) return "pay";
    if (stopKey.startsWith("stop:delete:")) return "delete";
    if (stopKey.startsWith("stop:public:")) return "post";
    if (stopKey.startsWith("stop:message:")) return "send";
  }
  const keys = [...(card.allowKeys ?? []), card.allowKey].filter((key): key is string => Boolean(key));
  if (keys.some((key) => key.startsWith("ask_bot:"))) return "ask";
  if (keys.length === 1 && REPLY_ACTION.test(keys[0]!)) return "reply";
  if (keys.length === 1 && SEND_ACTION.test(keys[0]!)) return "send";
  const tool = card.tool ?? "";
  if (ASK_TOOL.test(tool)) return "ask";
  if (isCommandTool(tool) || tool === "execute" || card.exactAllowKey) return "run";
  if (OPEN_TOOL.test(tool)) return "open";
  return "allow";
}

export const verbWord = (verb: CardVerb) => t(`ux.l1.verb.${verb}` as LocaleKey);
export const dontWord = (verb: CardVerb) => t(`ux.l1.dont.${verb}` as LocaleKey);

/** A place a delete key names, in words. */
function placeWords(target: Extract<FoldTarget, { kind: "delete-place" }>): string {
  if (target.where === "sql") return t("ux.l1.place.database", { name: target.name });
  if (target.where === "app") return target.name === "github" ? "GitHub" : target.name.charAt(0).toUpperCase() + target.name.slice(1);
  return target.name;
}

const payeeWords = (payee: string) => payee.replace(/^[^:]+:/, "");

/** One fold row, in the words the card and Settings share (1.3). */
export function foldRowWords(row: FoldScope, ctx: { bot: string }): string {
  const target = row.target;
  if (row.scope === "task") {
    switch (target.kind) {
      case "delete-folder": return t("ux.l1.row.taskFolder", { folder: target.folder });
      case "delete-place": return t("ux.l1.row.taskPlace", { place: placeWords(target) });
      case "delete-command": return t("ux.l1.row.taskCommand");
      case "public": return t("ux.l1.row.taskPlace", { place: target.where });
      case "pay": return t("ux.l1.row.taskPayee", { payee: payeeWords(target.payee) });
      default: return t("ux.l1.row.taskCommand");
    }
  }
  switch (target.kind) {
    case "delete-folder": return t("ux.l1.row.alwaysFolder", { folder: target.folder });
    case "delete-place": return t("ux.l1.row.alwaysDeletePlace", { place: placeWords(target) });
    case "delete-command": return t("ux.l1.row.alwaysUnplaced");
    case "public": return t("ux.l1.row.alwaysPublic", { where: target.where });
    case "pay": return t("ux.l1.row.taskPayee", { payee: payeeWords(target.payee) });
    case "exact-command": return t("ux.l1.row.alwaysExact");
    case "program": return t("ux.l1.row.alwaysProgram", { program: target.program, bot: ctx.bot });
    case "native-tool": return t("ux.l1.row.alwaysTool", { tool: target.tool });
    case "app-action": return t("ux.l1.row.alwaysAction", { action: actionGrantWords(target.key) ?? target.key });
    case "action-set": return t("ux.l1.row.alwaysSet", { n: target.keys.length, list: target.keys.map((key) => actionGrantWords(key) ?? key).join(", ") });
    case "mount-tool": return t("ux.l1.row.alwaysMount", { tool: target.tool, server: target.mountId.replace(/^custom:/, "").replace(/^external:[^:]+:[0-9a-f]+:/, "") });
    case "ask-bot": return t("ux.l1.row.alwaysAskBot", { bot: target.bot });
    case "routine": return t("ux.l1.row.routine", { routine: target.routineName ?? t("ux.l1.row.thisRoutine") });
  }
}

/** #36: a card with no Stop asking row whose why-line gives the reason for asking, not for the missing choice: a guard that
 * is read ahead of every saved choice, a stop with no place to keep one for, or a call no saved choice can name. The
 * others already say it (a wipe, someone new, a payment, Ask, a turn nobody started) or stop asking at another level. */
function savedChoiceMissing(card: FoldCard & { why?: { key?: unknown } }): boolean {
  const cardClass = card.cardClass;
  if (!cardClass || cardClass.unattended) return false;
  switch (cardClass.reason) {
    case "always-ask": return card.why?.key !== "ux.l1.why.alwaysAsk";
    case "sensitive-guard": case "unread-call": case "prompt-guard": case "outside-turn": case "local-computer-block": case "no-grant": return true;
    case "stop-line": return cardClass.stop?.kind === "delete" || cardClass.stop?.public === true;
    default: return false;
  }
}

/** #36: the one line a card says when it offers no Stop asking choice here.
 * Once: on the owner's computer, the card has no rows at all (savedChoiceMissing).
 * Elsewhere: the card has rows, but this surface cannot give them (a browser
 * pairing; a surface not yet known says nothing). No card promises "every
 * time": a guard Full access skips and an unread call that is not a wipe (owner
 * No limits runs it) can all stop asking another way (1.0.24 grant-fold, 1.0.25
 * S10). Nothing for the special cards, for a card only the computer
 * may allow (its own notice says so), and for a card with no asking bot. */
export function noFoldKey(card: (FoldCard & { why?: { key?: unknown } }) | undefined, ctx: { special: boolean; computerOnly: boolean; desktop: boolean; owner: boolean; browser: boolean; bot: boolean }): LocaleKey | undefined {
  if (!card || ctx.special || ctx.computerOnly || !ctx.bot) return undefined;
  if (cardFoldRows(card).length > 0) return !ctx.owner && ctx.browser ? "ux.l1.card.noFoldElsewhere" : undefined;
  return ctx.desktop && savedChoiceMissing(card) ? "ux.l1.card.noFoldOnce" : undefined;
}

/** The level's name in the current app language. */
export function levelName(mode: "ask" | "auto" | "full" | "unlimited"): string {
  return t(mode === "unlimited" ? "slik.levelNoLimits" : mode === "full" ? "slik.levelFull" : mode === "auto" ? "slik.levelAuto" : "slik.levelAsk");
}

/** The composer spells out Ask on both the switch and its menu. */
export function chatLevelName(mode: Parameters<typeof levelName>[0]): string {
  return mode === "ask" ? "Ask first" : levelName(mode);
}
