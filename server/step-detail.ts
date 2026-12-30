// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the second click on a step reads (1.0.28, spec/STEPS.md): held in this process's memory and never written anywhere. What may be in a
// detail is decided before it gets here (step-detail-fields.ts); this file decides how long it stays: until the server stops, a Forget,
// or its chat is deleted, and the oldest go first when there are too many. A step is held once it ends; one that was stopped leaves nothing.
//
// What a call was asked and answered comes here straight from its driver (stepCalled, stepReturned) and rides on no event: an event goes on
// to every open window, the replay and the event log. The event of the same item only says when, and whose turn it is.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { knownTool, resultWords, type StepCall } from "./step-detail-fields.ts";
import type { StepDetail } from "../shared/step-detail.ts";

/** All details together: this many, and this much memory (two bytes a character, the most a text takes), the calls that still run
 * included. The oldest go first, those of finished steps before those that run. */
export const STEP_DETAIL_MAX = 5_000;
export const STEP_DETAIL_MAX_BYTES = 32 * 1024 * 1024;
const PENDING_MAX = 256;
/** A call larger than this is not held: no step of that size has a detail (four fields of CHECK_MAX characters are the most one may have). */
const CALL_MAX_BYTES = 2 * 1024 * 1024 + 4_096;
/** The memory `value` takes, or anything above `most` once it is more. A value that holds many small ones is counted by them too. */
function bytesOf(value: unknown, most: number): number {
  let bytes = 0;
  for (const left = [value]; left.length && bytes <= most;) {
    const one = left.pop();
    bytes += 16 + (typeof one === "string" ? one.length * 2 : 0);
    if (Array.isArray(one)) { bytes += one.length * 16; if (bytes <= most) for (const part of one) left.push(part); }
    else if (one && typeof one === "object") for (const [key, part] of Object.entries(one)) { bytes += 16 + key.length * 2; left.push(part); }
  }
  return bytes;
}

/** A call by what its driver's events carry. */
export interface StepAt { threadId: string; turnId?: string; itemId?: string }
const keyOf = ({ threadId, turnId, itemId }: StepAt): string => JSON.stringify([threadId, turnId, itemId]);
const rowOf = (threadId: string, messageId: string): string => `${threadId}\n${messageId}`;

export class StepDetailStore {
  /** The steps that ended, oldest first, as JSON: a text cut from a long output would keep all of it in memory. */
  #kept = new Map<string, { threadId: string; body: string; check?: () => boolean }>();
  // A missing detail can also mean eviction or restart. Only these ids were actually cleared by Forget.
  #cleared = new Set<string>();
  #bytes = 0;
  /** The calls that run now. `call` until the fold of its start made it a `detail`. */
  #pending = new Map<string, { threadId: string; turnId?: string; call?: StepCall; messageId?: string; detail?: StepDetail; result?: ReturnType<typeof resultWords>; bytes: number }>();

  /** A driver: a call began. A tool that is not known is not held at all. */
  called(at: StepAt, call: StepCall): void {
    if (!knownTool(call.tool)) return;
    const key = keyOf(at), bytes = bytesOf(call.input, CALL_MAX_BYTES);
    this.#letGo(key);
    if (bytes > CALL_MAX_BYTES) return;
    if (this.#pending.size >= PENDING_MAX) this.#letGo(this.#pending.keys().next().value!);
    this.#pending.set(key, { threadId: at.threadId, turnId: at.turnId, call, bytes });
    this.#bytes += bytes; this.#fit();
  }
  /** A driver: what that call answered. Only its words are held, and of a text too long to keep only that it was. */
  returned(at: StepAt, result: unknown): void {
    const held = this.#pending.get(keyOf(at));
    if (!held) return;
    const before = bytesOf(held.result, Infinity), words = resultWords(result);
    // a copy: a text that was cut from a longer one would keep all of that in memory
    held.result = typeof words === "string" ? structuredClone(words) : words;
    this.#count(held, held.bytes - before + bytesOf(held.result, Infinity));
  }
  /** The call has its row. `make` says what of it may be kept, or answers nothing when there must be no detail. */
  start(at: StepAt, messageId: string, make: (call: StepCall) => StepDetail | undefined): void {
    const key = keyOf(at), held = this.#pending.get(key);
    const detail = held?.call && make(held.call);
    if (!detail) return this.#letGo(key);
    Object.assign(held!, { call: undefined, messageId, detail });
    this.#count(held!, bytesOf(detail, Infinity) + bytesOf(held!.result, Infinity));
  }
  /** Keeps the detail of a step that ended. `complete` adds the result, or answers nothing when there must be no detail. `check` is the slow
   * look for forgotten words: the row and everything after it are stored without waiting, the looks go one at a time with as long a rest
   * after each for everything else, and nothing is read before its own look. A server that stops first keeps no detail, looked at or not. */
  finish(at: StepAt, messageId: string, complete: (detail: StepDetail, result: unknown) => StepDetail | undefined, check?: (detail: StepDetail) => boolean): boolean {
    const held = this.#pending.get(keyOf(at));
    this.#letGo(keyOf(at));
    if (!held?.detail || held.messageId !== messageId) return false;
    const detail = complete(held.detail, held.result);
    if (!detail) return false;
    this.#remove(rowOf(held.threadId, messageId));
    const row = rowOf(held.threadId, messageId), body = JSON.stringify(detail);
    this.#kept.set(row, { threadId: held.threadId, body, ...(check ? { check: () => check(JSON.parse(body) as StepDetail) } : {}) });
    this.#bytes += body.length * 2; this.#fit();
    if (check && this.#unchecked.push(row) === 1) setImmediate(this.#checkNext);
    return true;
  }
  /** The rows that wait for their look, oldest first. */
  #unchecked: string[] = [];
  #checkNext = (): void => {
    const from = performance.now();
    this.#check(this.#unchecked[0]!);
    this.#unchecked.shift();
    if (this.#unchecked.length) setTimeout(this.#checkNext, performance.now() - from).unref();
  };
  /** A look that fails says nothing about the words, so that detail goes too. */
  #check(row: string): void {
    const held = this.#kept.get(row), check = held?.check;
    if (!check) return;
    delete held.check;
    let clean = false;
    try { clean = check(); } catch { /* not looked through */ }
    if (!clean) this.#remove(row);
  }
  /** A turn that ended takes the calls it left open with it. */
  endTurn(threadId: string, turnId: string | undefined): void {
    for (const [key, held] of this.#pending) if (held.threadId === threadId && (!turnId || !held.turnId || held.turnId === turnId)) this.#letGo(key);
  }
  read(threadId: string, messageId: string): StepDetail | undefined {
    const row = rowOf(threadId, messageId);
    this.#check(row);
    const held = this.#kept.get(row);
    return held && (JSON.parse(held.body) as StepDetail);
  }
  pending(threadId: string, messageId: string, turnId: string): StepDetail | undefined {
    for (const held of this.#pending.values()) {
      if (held.threadId === threadId && held.messageId === messageId && held.turnId === turnId) return held.detail;
    }
  }
  cleared(threadId: string, messageId: string): boolean { return this.#cleared.has(rowOf(threadId, messageId)); }
  forget(): void {
    for (const row of this.#kept.keys()) this.#cleared.add(row);
    for (const held of this.#pending.values()) if (held.messageId) this.#cleared.add(rowOf(held.threadId, held.messageId));
    while (this.#cleared.size > STEP_DETAIL_MAX + PENDING_MAX) this.#cleared.delete(this.#cleared.values().next().value!);
    this.clear();
  }
  drop(threadId: string): void {
    for (const row of this.#cleared) if (row.startsWith(threadId + "\n")) this.#cleared.delete(row);
    this.endTurn(threadId, undefined);
    for (const [key, held] of this.#kept) if (held.threadId === threadId) this.#remove(key);
  }
  clear(): void { this.#pending.clear(); this.#kept.clear(); this.#bytes = 0; }
  #fit(): void {
    while (this.#kept.size > STEP_DETAIL_MAX || (this.#kept.size && this.#bytes > STEP_DETAIL_MAX_BYTES)) this.#remove(this.#kept.keys().next().value!);
    while (this.#bytes > STEP_DETAIL_MAX_BYTES) this.#letGo(this.#pending.keys().next().value!);
  }
  #count(held: { bytes: number }, bytes: number): void { this.#bytes += bytes - held.bytes; held.bytes = bytes; this.#fit(); }
  #letGo(key: string): void { this.#bytes -= this.#pending.get(key)?.bytes ?? 0; this.#pending.delete(key); }
  #remove(key: string): void { this.#bytes -= (this.#kept.get(key)?.body.length ?? 0) * 2; this.#kept.delete(key); }
}

/** The running server's store. None in a Cloud home, in a tool or in a worker: the calls below then do nothing. */
let running: StepDetailStore | undefined;
export function runStepDetails(dataDir: string): StepDetailStore {
  // a build of 1.0.28 that was never released wrote the details to this file (a database, so with its two companions); no version reads it
  for (const name of ["step-details.db", "step-details.db-wal", "step-details.db-shm"]) {
    try { rmSync(join(dataDir, name), { force: true }); } catch (error) { console.warn(`step details: ${name} could not be removed: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return running = new StepDetailStore();
}
/** A driver calls these beside its item.started and item.completed. A driver whose engine gives a call no name of its own passes none. */
export function stepCalled(at: StepAt, call: { tool: unknown; input: unknown } | undefined): void { if (typeof call?.tool === "string" && at.itemId) running?.called(at, { tool: call.tool, input: call.input }); }
export const stepReturned = (at: StepAt, result: unknown): void => running?.returned(at, result);
/** Every live Forget calls this: a detail may hold the words that are being forgotten. */
export const clearStepDetails = (): void => running?.forget();
/** A deleted chat. */
export const dropStepDetails = (threadId: string): void => running?.drop(threadId);
