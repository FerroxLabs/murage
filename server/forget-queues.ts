// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING round 4 (REWRITE + HOLD; owners: this rewrite and hold = q1026-t2fix, the Forget promise = Sean). A Forget rewrites every
// queued service card's row in its decision queue (narrow-denials.ts ProducerApprovalQueue, memory/service-approval.ts MemoryApprovalQueue)
// with the transcript's "[forgotten]" mask; Store.forgetWordsInChats calls forgetWordsInQueues first, so a queue write that fails throws
// before any chat changes and the forget is retried whole. A row whose CALL changed (its input or action would send or act on the words) is
// held: its Allow is refused and never delivered, also when recovery would run it; the owner asks again for a new card. A row whose view
// alone changed stays answerable. A row whose delivery is in flight is left to finish (its Allow came before the Forget).
import { database } from './database.ts';
import { readRecord } from './decision/records.ts';
import { foundForForget, maskWords, wordSpans } from './memory/forget-match.ts';
import { heldVenuePost } from './venue-post-held.ts';

export const FORGET_HELD_MESSAGE = 'A forget changed this request after it was asked, so it was not run. Ask again if you still want it.';
const KEPT_KEYS = new Set(['tool', 'ref', 'approvalId', 'epoch', 'queueRef', 'requestId', 'kind', 'turnId']);
export function maskDeep<T>(value: T, words: readonly string[], key = '', left?: () => void): T {
  if (typeof value === 'string') return (KEPT_KEYS.has(key) ? value : maskWords(value, words, left)) as T;
  if (Array.isArray(value)) return value.map(child => maskDeep(child, words, '', left)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, child]) => [k, maskDeep(child, words, k, left)])) as T;
  return value;
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
type Row = { item: { call: unknown; forgetHeld?: true }; forgetMasked?: true; forgetHeld?: true; renewedFrom?: unknown; result?: string; progress?: Record<string, unknown> };
/** The words a call would send that its row does not hold: a venue post's call names only its held row (index.ts serveVenuePost), and
 * "Post it" posts that row's text (venue-post.ts answerHeldVenuePost), which can run past the card's 280-character preview. */
function storedText(call: unknown): string | undefined {
  const { tool, input } = (call ?? {}) as { tool?: unknown; input?: { heldId?: unknown } };
  return tool === 'venue_post' && typeof input?.heldId === 'string' ? heldVenuePost(database(), input.heldId)?.text : undefined;
}
/** `entry` with `words` masked, or undefined when it holds none; `open`: the card can still be answered (a changed call is then held).
 * Words that cannot be masked stay as they are and are said (`left`); in the call they hold it too. */
export function forgetRow<E extends Row>(entry: E, words: readonly string[], open: boolean, left?: () => void): E | undefined {
  const parts = { item: entry.item, renewedFrom: entry.renewedFrom, result: entry.result, progress: entry.progress };
  let doubt = false;
  maskDeep(entry.item.call, words, '', () => { doubt = true; });
  const masked = maskDeep(parts, words, '', left), stored = storedText(entry.item.call);
  // a call that acts on words stored outside its row changes with them although the row does not (MAIN-RULING :36440, Astra :36434)
  const storedChanged = stored !== undefined && foundForForget(stored, text => wordSpans(text, words));
  if (same(masked, parts) && !storedChanged && !(open && doubt)) return undefined;
  const held = open && (storedChanged || doubt || !same(masked.item.call, entry.item.call));
  // the decision engine reads the hold off the item: its Deny and Cancel still end the card although the call no longer matches (round 5 H2)
  if (held) masked.item = { ...masked.item, forgetHeld: true as const };
  return { ...entry, ...Object.fromEntries(Object.entries(masked).filter(([, value]) => value !== undefined)), forgetMasked: true, ...(held ? { forgetHeld: true } : {}) } as E;
}
/** Forget requests that land while a card request is open and not yet staged (openAnswerAsSendCard awaits between queue.open and
 * queue.present): no row exists for the Forget to rewrite, so stage writes the row with their words masked and held as forgetRow would
 * have (round 11, probe L). Only a Forget after the open counts; a phrase forgotten earlier is the card's own business. */
export class OpenForgets {
  private readonly open = new Map<string, { item: { proof: unknown; ref: string }; words: string[] }>();
  note(item: { proof: unknown; ref: string }): void { this.open.set(item.ref, { item, words: [] }); }
  forget(words: readonly string[], botId: string | null): void {
    for (const pending of this.open.values()) if (forgetReaches({ proof: pending.item.proof, approvalId: pending.item.ref }, botId)) pending.words.push(...words);
  }
  /** The words of every reaching Forget since the request was opened; the request is staged now, so it is no longer tracked. */
  take(ref: string): readonly string[] { const words = this.open.get(ref)?.words ?? []; this.open.delete(ref); return words; }
}
/** `entry` as stage writes it: masked, and held when its call changed, by the Forgets `OpenForgets.take` returned. */
export function forgetStaged<E extends Row>(entry: E, words: readonly string[]): E { return (words.length ? forgetRow(entry, words, true) : undefined) ?? entry; }
/** The refusal a held row's Allow gets (its delivery is never called). */
export const forgetHeldDelivery = () => ({ state: 'failed' as const, code: 'forget_held', message: FORGET_HELD_MESSAGE });

/** A bot's Forget reaches only that bot's cards (the bot of the card's proof, else of its decision record); the owner's Settings Forget
 * (botId null) reaches every card. A card whose bot cannot be told is reached (the words go). */
export function forgetReaches(item: { proof: unknown; approvalId: string }, botId: string | null): boolean {
  if (botId === null) return true;
  const proofBot = (item.proof as { botId?: unknown } | null | undefined)?.botId;
  const bot = typeof proofBot === 'string' && proofBot !== '' ? proofBot : readRecord(database(), item.approvalId)?.bot_id;
  return bot === undefined || bot === botId;
}
export interface ForgetQueue { forgetWords(words: readonly string[], botId: string | null, left: () => void, rewriteCards: (approvalIds: string[]) => void): void }
const queues = new Map<string, ForgetQueue>();
/** The newest queue of each file (a restart or a test reopens a file with a new instance). */
export function trackForgetQueue(file: string, queue: ForgetQueue): void { queues.set(file, queue); }
/** Every live queue with `words` masked in the rows `botId`'s Forget reaches; each queue first hands `rewriteCards` the approval ids of
 * the open cards it changes (Store.forgetWordsInCard), then writes its file, so a failed card rewrite leaves the row to the retry.
 * Throws when a card or a file cannot be written. */
export function forgetWordsInQueues(words: readonly string[], botId: string | null, left: () => void, rewriteCards: (approvalIds: string[]) => void): void {
  for (const queue of queues.values()) queue.forgetWords(words, botId, left, rewriteCards);
}
