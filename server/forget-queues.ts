// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING round 4 (REWRITE + HOLD; owners: this rewrite and hold = q1026-t2fix, the Forget promise = Sean). A Forget rewrites every
// queued service card's row in its decision queue (narrow-denials.ts ProducerApprovalQueue, memory/service-approval.ts MemoryApprovalQueue)
// with the transcript's "[forgotten]" mask; Store.forgetWordsInChats calls forgetWordsInQueues first, so a queue write that fails throws
// before any chat changes and the forget is retried whole. A row whose CALL changed (its input or action would send or act on the words) is
// held: its Allow is refused and never delivered, also when recovery would run it; the owner asks again for a new card. A row whose view
// alone changed stays answerable. A row whose delivery is in flight is left to finish (its Allow came before the Forget).
import { maskWords } from './memory/forget-match.ts';

export const FORGET_HELD_MESSAGE = 'A forget changed this request after it was asked, so it was not run. Ask again if you still want it.';
const KEPT_KEYS = new Set(['tool', 'ref', 'approvalId', 'epoch', 'queueRef', 'requestId', 'kind', 'turnId']);
function maskDeep<T>(value: T, words: readonly string[], key = ''): T {
  if (typeof value === 'string') return (KEPT_KEYS.has(key) ? value : maskWords(value, words)) as T;
  if (Array.isArray(value)) return value.map(child => maskDeep(child, words)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, child]) => [k, maskDeep(child, words, k)])) as T;
  return value;
}
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
type Row = { item: { call: unknown }; forgetMasked?: true; forgetHeld?: true; renewedFrom?: unknown; result?: string; progress?: Record<string, unknown> };
/** `entry` with `words` masked, or undefined when it holds none; `open`: the card can still be answered (a changed call is then held). */
export function forgetRow<E extends Row>(entry: E, words: readonly string[], open: boolean): E | undefined {
  const parts = { item: entry.item, renewedFrom: entry.renewedFrom, result: entry.result, progress: entry.progress };
  const masked = maskDeep(parts, words);
  if (same(masked, parts)) return undefined;
  const held = open && !same(masked.item.call, entry.item.call);
  return { ...entry, ...Object.fromEntries(Object.entries(masked).filter(([, value]) => value !== undefined)), forgetMasked: true, ...(held ? { forgetHeld: true } : {}) } as E;
}
/** The refusal a held row's Allow gets (its delivery is never called). */
export const forgetHeldDelivery = () => ({ state: 'failed' as const, code: 'forget_held', message: FORGET_HELD_MESSAGE });

export interface ForgetQueue { forgetWords(words: readonly string[]): string[] }
const queues = new Map<string, ForgetQueue>();
/** The newest queue of each file (a restart or a test reopens a file with a new instance). */
export function trackForgetQueue(file: string, queue: ForgetQueue): void { queues.set(file, queue); }
/** Every live queue with `words` masked in its rows; answers the approval ids of the open cards it changed. Throws when a file cannot be written. */
export function forgetWordsInQueues(words: readonly string[]): string[] {
  return [...queues.values()].flatMap(queue => queue.forgetWords(words));
}
