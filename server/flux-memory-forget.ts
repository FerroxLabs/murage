// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Forget on delete (FLUX-SPACES-CAPTURE-FORGET-106 R4). A deleted conversation is forgotten in every bot space it was captured
// to: POST /v1/memory/spaces/{space}/forget {"thread": tag}, then GET /v1/memory/operations/{id} until it is done. A deleted bot's
// space is deleted: DELETE /v1/memory/spaces/{space} (a hard shred), then the same poll. The obligation is a row in flux_mem_owed
// written in the deletion's own transaction (owner-deletions.ts recordOwnerDeletion), so it survives a crash or a restart:
// `start()` resumes every row.
//
// While forget-by-thread is not live (400/404/405/422), the receipted captures are forgotten by id (<= 100 per call), and the row
// stays owed (hourly) until a thread forget answers: only that covers a capture whose receipt a crash lost (R4.7).
// A row is bound forever to the key it was captured with: another key sends nothing (another account's answer proves nothing).
// A 409 latches "Flux Memory is off" for that key (no more capture) and the forget keeps going on the slow cadence.
import type { DatabaseSync } from "node:sqlite";
import { fluxUsageHeaders } from "./flux-usage-tags.ts";

import { FLUX_KEY_BOUND_CODE, FLUX_MEMORY_API_BASE } from "./flux-memory-capture.ts";
import { FLUX_MEMORY_APP, FLUX_MEMORY_APP_HEADER } from "./flux-memory-wire.ts";
import {
  allFluxForgets, currentFluxForget, dropFluxReceipts, dueFluxForgets, dueFluxMessageForgets, finishFluxForget, finishFluxMessageForget, fluxKeyFingerprint, fluxMessageForgetsOfKey, fluxMessageOpenKeys, fluxMessageReceipts, fluxRouteProven, fluxThreadReceipts,
  fluxAttemptPending, nextFluxForgetAt, resolveFluxMessageAttempts, setFluxKeyOff, updateFluxForget, updateFluxMessageForget, type FluxForgetRow, type FluxMessageForgetRow,
} from "./flux-memory-spaces.ts";

/** DELETE backoff by attempts, then SLOW_MS. */
export const FORGET_BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000, 2 * 60 * 60_000] as const;
/** Poll backoff by polls, then POLL_CAP_MS. */
export const POLL_BACKOFF_MS = [5_000, 15_000, 60_000, 5 * 60_000] as const;
export const POLL_CAP_MS = 30 * 60_000;
export const SLOW_MS = 6 * 60 * 60_000;
export const NO_KEY_MS = 10 * 60_000;
export const BUSY_MS = 10_000;
export const ERROR_MS = 60_000;
export const FORGET_TIMEOUT_MS = 30_000;
/** Forget-by-thread not live yet: the row is tried again this often (the ids fallback runs each time). */
export const FALLBACK_MS = 60 * 60_000;
/** The ids fallback sends at most this many source ids per call. */
export const FALLBACK_BATCH = 100;
/** A key the owner removes or changes waits at most this long for the deletes still owed with it. */
export const KEY_CHANGE_LIMIT_MS = 5_000;
const KEY_CHANGE_LINES = 8;
/** Before a key goes, an accepted delete (or one that overtook a capture) is asked again this often, until the limit. */
const KEY_CHANGE_AGAIN_MS = 500;
const OP_ID = /^[A-Za-z0-9._:-]{1,200}$/;
const BODY_MAX = 65_536;

export interface FluxForgetDeps {
  db: () => DatabaseSync;
  key: () => string | null;
  /** A capture for the row's thread (a thread row) or of the row's bot (a bot row) is in flight or within its grace
   * (flux-memory-capture.ts busy / botBusy). */
  busy: (row: FluxForgetRow) => boolean;
  fetch?: typeof globalThis.fetch;
  dispatcher?: (url: string) => unknown;
  now?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  log?: (line: string) => void;
}

interface Answer { status: number; body: unknown }

const backoff = (list: readonly number[], index: number, cap: number): number => list[index] ?? cap;

/** Tolerant reading of FluxMain's answers (section 6); the shape is pinned again when the spaces PR lands. */
export function readOperation(body: unknown): { id: string | null; status: "completed" | "failed" | "pending" | "already_deleted" } {
  const value = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const nested = value.operation && typeof value.operation === "object" ? value.operation as Record<string, unknown> : {};
  const rawId = value.operation_id ?? value.id ?? nested.id;
  const id = typeof rawId === "string" && OP_ID.test(rawId) ? rawId : null;
  const rawStatus = String(value.status ?? value.state ?? nested.status ?? "").toLowerCase();
  // flux-router PR #492: an erasure request is 'pending', 'done' or 'failed'; a DELETE of a space already gone answers 'already_deleted'
  const status = rawStatus === "done" || rawStatus === "completed" || rawStatus === "succeeded" ? "completed"
    : rawStatus === "already_deleted" ? "already_deleted"
    : rawStatus === "failed" || rawStatus === "error" ? "failed" : "pending";
  return { id, status };
}

export function errorCode(body: unknown): string | null {
  const value = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const error = value.error && typeof value.error === "object" ? value.error as Record<string, unknown> : {};
  const code = error.code ?? value.code;
  return typeof code === "string" ? code : null;
}

export class FluxMemoryForget {
  private readonly deps: FluxForgetDeps;
  private timer: unknown = null;
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;
  /** Set from the last pass before a key change until the change is settled (keySettled): requests end with it, no row waits for its
   * grace or backoff, and no ordinary pass starts. */
  private leaving: AbortSignal | null = null;
  /** Ends the ordinary pass's request when the key is about to go. */
  private ordinary = new AbortController();
  // No parameter property: the server runs under Node type stripping.
  constructor(deps: FluxForgetDeps) { this.deps = deps; }

  private now(): number { return (this.deps.now ?? Date.now)(); }
  private log(line: string): void { try { (this.deps.log ?? console.info)(line); } catch { /* ignore */ } }

  /** At boot: every row a crash or a restart left behind is resumed. */
  start(): Promise<void> { this.stopped = false; return this.tick(); }

  /** A deletion was recorded (onOwnerDeletion) or the key changed: look again soon. */
  poke(): void { if (!this.stopped) this.arm(0); }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) (this.deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
  }

  /** The owner disconnects Flux or saves another key (`nextKey`): a row is bound to its key, so each one still open with the current key is
   * asked now, before that key is gone, and an accepted delete is polled until Flux says it is done. Never throws and never holds the
   * change longer than the limit; what stays open keeps its row (fluxDeletesWaiting tells the owner). The worker then rests until
   * keySettled: the key is still the old one while the desktop writes the new one. */
  async sendBeforeKeyGoes(nextKey: string | null | undefined, limitMs: number = KEY_CHANGE_LIMIT_MS): Promise<void> {
    try {
      const key = this.deps.key();
      if (this.stopped || !key || key === nextKey) return;
      const limit = AbortSignal.timeout(limitMs);
      this.leaving = limit;
      // the ordinary pass ends first: it never uses the key after this, nor writes over an answer below
      this.ordinary.abort();
      await this.running;
      const db = this.deps.db(), fp = fluxKeyFingerprint(key), jobs: Array<() => Promise<void>> = [];
      const ask = async (row: FluxForgetRow): Promise<void> => {
        await this.step(row);
        const now = currentFluxForget(db, row);
        // last in the line: accepted and not yet done, or asked before its capture reached Flux
        if (now?.state !== "polling" && !(now?.lastStatus === 404 && this.deps.busy(now))) return;
        // the whole pass is one step of the row's own backoff, however often it asks
        const next = { ...now, attempts: row.attempts, polls: row.state === now.state ? row.polls : now.polls };
        const accepted = row.state === "owed" && now.state === "polling";
        jobs.push(async () => { await this.pause(accepted ? 0 : KEY_CHANGE_AGAIN_MS, limit); if (!limit.aborted) await ask(next); });
      };
      const chats = (threadId: string) => allFluxForgets(db).filter((chat) => chat.kind === "thread" && chat.keyFp === fp && chat.threadId === threadId);
      const message = async (row: FluxMessageForgetRow): Promise<void> => {
        const before = chats(row.threadId).map((chat) => chat.space);
        await this.forgetMessage(row);
        // a save never answered: its chat is owed a delete only now, and is asked in this pass too
        for (const chat of chats(row.threadId)) if (!before.includes(chat.space)) await ask(chat);
      };
      const rows = (state: FluxForgetRow["state"]) => allFluxForgets(db).filter((row) => row.keyFp === fp && row.state === state).map((row) => () => ask(row));
      jobs.push(...rows("owed"), ...fluxMessageForgetsOfKey(db, fp).map((row) => () => message(row)), ...rows("polling"));
      const line = async () => { for (let job = jobs.shift(); job && !limit.aborted; job = jobs.shift()) await job().catch(() => {}); };
      await Promise.all(Array.from({ length: KEY_CHANGE_LINES }, line));
    } catch { this.log("[flux] memory-forget before a key change failed"); }
  }

  /** The key change ended (saved, undone or given up; index.ts, the credential fence): the worker goes on with the key that is there now. */
  keySettled(): void {
    if (!this.leaving) return;
    this.leaving = null;
    this.ordinary = new AbortController();
    this.rearm();
  }

  private pause(ms: number, limit: AbortSignal): Promise<void> {
    if (!ms || limit.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); limit.removeEventListener("abort", done); resolve(); };
      const timer = setTimeout(done, ms);
      limit.addEventListener("abort", done);
    });
  }

  private arm(ms: number): void {
    if (this.stopped) return;
    if (this.timer !== null) (this.deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>)))(this.timer);
    const set = this.deps.setTimer ?? ((run: () => void, delay: number) => { const t = setTimeout(run, delay); (t as { unref?: () => void }).unref?.(); return t; });
    this.timer = set(() => { this.timer = null; void this.tick(); }, Math.max(0, ms));
  }

  /** One pass over the due rows. Only one pass runs at a time; a poke during it runs another after it. */
  tick(): Promise<void> {
    if (this.leaving) return Promise.resolve();
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again && !this.stopped && !this.leaving);
      } finally {
        this.running = null;
        this.rearm();
      }
    })();
    return this.running;
  }

  private rearm(): void {
    if (this.stopped) return;
    try {
      const db = this.deps.db();
      const at = nextFluxForgetAt(db);
      if (at === null) return;
      this.arm(at - this.now());
    } catch {
      this.arm(ERROR_MS);
    }
  }

  private async pass(): Promise<void> {
    let rows: FluxForgetRow[];
    try { rows = dueFluxForgets(this.deps.db(), this.now()); } catch { return; }
    for (const row of rows) {
      if (this.stopped || this.leaving) return;
      try { await this.step(row); }
      catch {
        // a database or parse error leaves the row as it was, due again soon
        try { updateFluxForget(this.deps.db(), row, { nextAt: this.now() + ERROR_MS }); } catch { /* the next pass sees it */ }
      }
    }
    let messages: FluxMessageForgetRow[];
    try { messages = dueFluxMessageForgets(this.deps.db(), this.now()); } catch { return; }
    for (const row of messages) {
      if (this.stopped || this.leaving) return;
      try { await this.forgetMessage(row); }
      catch { try { updateFluxMessageForget(this.deps.db(), row, { attempts: row.attempts, nextAt: this.now() + ERROR_MS, lastStatus: row.lastStatus }); } catch { /* the next pass sees it */ } }
    }
  }

  /** GAPCHECK row 5: one forgotten memory's message, forgotten by id in each (space, key) its turn was captured to. Each key erases by itself:
   * what is open under another key (a receipt, an unanswered send, a chat delete) never holds up this one, and is never sent with it. A receipt goes
   * once Flux confirmed its delete (200, 410, already_deleted, or the whole thread or space already gone); the row is sent only when no copy is
   * left open under any key. */
  private async forgetMessage(row: FluxMessageForgetRow): Promise<void> {
    const db = this.deps.db(), key = this.deps.key(), fp = key ? fluxKeyFingerprint(key) : null, now = this.now();
    const thread = { space: "", keyFp: "", kind: "thread", threadId: row.threadId, threadTag: "", botId: "", state: "owed", opId: null, attempts: 0, polls: 0, nextAt: 0, createdAt: 0, lastStatus: null, fallbackAt: null } as FluxForgetRow;
    let deadline: number | null = null;
    // a send still waiting for its answer, under any key, is looked at again at its deadline
    const later = (ms: number, status: number | null, attempts = row.attempts) => {
      const at = this.now() + ms;
      updateFluxMessageForget(db, row, { attempts, nextAt: deadline === null ? at : Math.min(at, deadline), lastStatus: status });
    };
    if (!this.leaving && this.deps.busy(thread)) { later(BUSY_MS, row.lastStatus); return; }
    const sends = resolveFluxMessageAttempts(db, row, now);
    deadline = sends.next;
    // the chat's delete under this key covers this message: the same pass asks it, then looks here again
    if (fp && sends.owed.includes(fp)) { this.again = true; return; }
    if (!key || !fp) { later(NO_KEY_MS, row.lastStatus); return; }
    const chats = allFluxForgets(db).filter(owed => owed.kind === "thread" && owed.threadId === row.threadId && owed.keyFp === fp);
    for (const capture of fluxMessageReceipts(db, row)) {
      if (this.stopped) return;
      if (capture.keyFp !== fp || chats.some(chat => chat.space === capture.space)) continue;
      const answer = await this.request("POST", `${FLUX_MEMORY_API_BASE}/spaces/${encodeURIComponent(capture.space)}/forget`, key, { source_ids: [capture.sourceId] }, { ...thread, space: capture.space, keyFp: fp });
      const code = errorCode(answer.body);
      if (answer.status === 409 && code !== "memory_thread_forgotten") {
        setFluxKeyOff(db, fp, code, this.now());
        later(SLOW_MS, 409);
        return;
      }
      // forgotten: 200, gone (410 / already_deleted), the whole thread forgotten (409) or the space shredded (404 memory_not_found)
      const ok = answer.status === 200 || answer.status === 410 || code === "already_deleted" || answer.status === 409 || (answer.status === 404 && code === "memory_not_found")
        || (answer.status >= 200 && answer.status < 300 && readOperation(answer.body).status === "already_deleted");
      if (!ok) { later(backoff(FORGET_BACKOFF_MS, row.attempts, SLOW_MS), answer.status, row.attempts + 1); return; }
      dropFluxReceipts(db, capture, [capture.sourceId]);
    }
    const open = fluxMessageOpenKeys(db, row);
    if (open.length === 0) {
      finishFluxMessageForget(db, row, row.lastStatus);
      this.log("[flux] memory-forget ok kind=message");
    } else if (open.includes(fp)) {
      // this key's own chat delete, or its unanswered send: looked at again when that is next due, never before
      later(Math.max(BUSY_MS, Math.min(...chats.map(chat => chat.nextAt), now + SLOW_MS) - now), row.lastStatus);
    } else later(SLOW_MS, -1);
  }

  private async request(method: "DELETE" | "GET" | "POST", url: string, key: string, payload?: unknown, row?: FluxForgetRow): Promise<Answer> {
    const doFetch = this.deps.fetch ?? globalThis.fetch;
    try {
      const response = await doFetch(url, {
        method,
        headers: { authorization: `Bearer ${key}`, [FLUX_MEMORY_APP_HEADER]: FLUX_MEMORY_APP, ...fluxUsageHeaders({ feature: "memory", botId: row?.botId, threadId: row?.threadId }), ...(payload === undefined ? {} : { "content-type": "application/json" }) },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        redirect: "manual",
        signal: this.leaving ?? AbortSignal.any([this.ordinary.signal, AbortSignal.timeout(FORGET_TIMEOUT_MS)]),
        ...(this.deps.dispatcher ? { dispatcher: this.deps.dispatcher(url) } : {}),
      } as RequestInit);
      let body: unknown = null;
      try {
        const text = await response.text();
        body = text.length <= BODY_MAX ? JSON.parse(text) : null;
      } catch { body = null; }
      return { status: response.status, body };
    } catch {
      return { status: 0, body: null };
    }
  }

  /** A 409 key_bound answered to a forget. The row is done only when this key never wrote in that space (no proof row, no receipt)
   * and Flux never accepted a forget of it (not polling): else the owner's delete of data this key did write would be dropped. The
   * key is never latched either way; an unproven-ownership row stays owed on the slow cadence. */
  private keyBound(row: FluxForgetRow, at: number): boolean {
    const db = this.deps.db();
    if (row.state === "polling" || fluxRouteProven(db, row.space, row.keyFp) || fluxAttemptPending(db, row.space, row.keyFp)) {
      updateFluxForget(db, row, { nextAt: at + SLOW_MS, lastStatus: 409 });
      this.log("[flux] memory-forget waiting status=409 key_bound");
      return false;
    }
    finishFluxForget(db, row);
    this.log("[flux] memory-forget ok status=409 key_bound");
    return true;
  }

  private async step(row: FluxForgetRow): Promise<void> {
    const db = this.deps.db();
    const now = this.now();
    const key = this.deps.key();
    if (!key) { updateFluxForget(db, row, { nextAt: now + NO_KEY_MS }); return; }
    const fp = fluxKeyFingerprint(key);
    // bound to the key it was captured with: another key sends nothing
    if (fp !== row.keyFp) { updateFluxForget(db, row, { nextAt: now + SLOW_MS, lastStatus: -1 }); return; }
    // a capture of this thread (or of this bot, anywhere) in flight: wait until it settles, then the grace
    if (!this.leaving && this.deps.busy(row)) { updateFluxForget(db, row, { nextAt: now + BUSY_MS }); return; }
    const retry = (at: number, status: number) => updateFluxForget(db, row, { state: "owed", opId: null, attempts: row.attempts + 1, nextAt: at + backoff(FORGET_BACKOFF_MS, row.attempts, SLOW_MS), lastStatus: status });
    const done = (status: number | string) => { finishFluxForget(db, row); this.log(`[flux] memory-forget ok kind=${row.kind} status=${status}`); };

    if (row.state === "polling" && row.opId) {
      const answer = await this.request("GET", `${FLUX_MEMORY_API_BASE}/operations/${encodeURIComponent(row.opId)}`, key, undefined, row);
      const at = this.now();
      // the key never wrote in that space (the owner changed the Flux key): nothing of this key's to forget, the key stays on
      if (answer.status === 409 && errorCode(answer.body) === FLUX_KEY_BOUND_CODE) { this.keyBound(row, at); return; }
      if (answer.status === 409) {
        setFluxKeyOff(db, fp, errorCode(answer.body), at);
        updateFluxForget(db, row, { nextAt: at + SLOW_MS, lastStatus: 409 });
        return;
      }
      // the operation is unknown: owed again, one forget backoff step (no spin)
      if (answer.status === 404) { retry(at, 404); return; }
      if (answer.status >= 200 && answer.status < 300) {
        const op = readOperation(answer.body);
        if (op.status === "completed" || op.status === "already_deleted") { done("poll"); return; }
        if (op.status === "failed") { retry(at, answer.status); return; }
      }
      updateFluxForget(db, row, { polls: row.polls + 1, nextAt: at + backoff(POLL_BACKOFF_MS, row.polls, POLL_CAP_MS), lastStatus: answer.status });
      return;
    }

    const spaceUrl = `${FLUX_MEMORY_API_BASE}/spaces/${encodeURIComponent(row.space)}`;
    // only before a key change: a capture of it may still be on its way to Flux
    const overtakes = this.deps.busy(row);
    const answer = row.kind === "bot"
      ? await this.request("DELETE", spaceUrl, key, undefined, row)
      : await this.request("POST", `${spaceUrl}/forget`, key, { thread: row.threadTag }, row);
    const at = this.now();
    const code = errorCode(answer.body);
    if (answer.status >= 200 && answer.status < 300) {
      const op = readOperation(answer.body);
      // the row's own key was told it is gone, or a replayed request already finished: done
      if (op.status === "already_deleted" || op.status === "completed") { done(answer.status); return; }
      if (op.id && op.status === "failed") { retry(at, answer.status); return; }
      if (op.id) {
        updateFluxForget(db, row, { state: "polling", opId: op.id, polls: 0, nextAt: at + POLL_BACKOFF_MS[0], lastStatus: answer.status });
        this.log(`[flux] memory-forget waiting kind=${row.kind} status=${answer.status}`);
        return;
      }
      // a success with no operation id proves nothing: ask again
      retry(at, answer.status);
      return;
    }
    // the row's own space is gone for the row's own key: done. Not when this overtook a capture: its space may only not be there yet
    if (answer.status === 404 && code === "memory_not_found") { if (overtakes) retry(at, 404); else done(404); return; }
    if (answer.status === 409 && row.kind === "thread" && code === "memory_thread_forgotten") { done("409 thread_forgotten"); return; }
    if (answer.status === 409 && code === FLUX_KEY_BOUND_CODE) { this.keyBound(row, at); return; }
    if (answer.status === 409) {
      setFluxKeyOff(db, fp, code, at);
      updateFluxForget(db, row, { nextAt: at + SLOW_MS, lastStatus: 409 });
      this.log("[flux] memory-forget waiting status=409");
      return;
    }
    const transient = answer.status === 0 || answer.status === 408 || answer.status === 429 || answer.status >= 500 || (answer.status >= 300 && answer.status < 400);
    if (transient) { retry(at, answer.status); return; }
    if (row.kind === "thread" && (answer.status === 400 || answer.status === 404 || answer.status === 405 || answer.status === 422)) {
      // forget-by-thread is not live: the receipted captures are forgotten by id; the row stays owed for the thread forget
      await this.fallback(row, key, answer.status);
      return;
    }
    // other 4xx (401, 403, a DELETE refused by an older proxy): the slow cadence
    updateFluxForget(db, row, { nextAt: at + SLOW_MS, lastStatus: answer.status });
    this.log(`[flux] memory-forget waiting kind=${row.kind} status=${answer.status}`);
  }

  /** The ids fallback (R4.4): receipts of (space, key, thread) in batches of 100. The row is never DONE from here (R4.7). */
  private async fallback(row: FluxForgetRow, key: string, status: number): Promise<void> {
    const db = this.deps.db();
    const url = `${FLUX_MEMORY_API_BASE}/spaces/${encodeURIComponent(row.space)}/forget`;
    for (;;) {
      if (this.stopped) return;
      const ids = fluxThreadReceipts(db, row, FALLBACK_BATCH);
      if (ids.length === 0) break;
      const answer = await this.request("POST", url, key, { source_ids: ids }, row);
      const code = errorCode(answer.body);
      // the main path's 409 policy (Astra M2): a forgotten thread is done; any other 409 latches Flux Memory off for the key and
      // the row goes on the slow cadence
      if (answer.status === 409 && code === "memory_thread_forgotten") {
        finishFluxForget(db, row);
        this.log("[flux] memory-forget ok kind=thread status=409 thread_forgotten");
        return;
      }
      if (answer.status === 409 && code === FLUX_KEY_BOUND_CODE) { this.keyBound(row, this.now()); return; }
      if (answer.status === 409) {
        const at = this.now();
        setFluxKeyOff(db, row.keyFp, code, at);
        updateFluxForget(db, row, { nextAt: at + SLOW_MS, lastStatus: 409 });
        this.log("[flux] memory-forget waiting status=409");
        return;
      }
      // the receipts go only when Flux says those captures are forgotten: 200, or 410 / already_deleted. A 202 (accepted, not yet
      // done) or any other 2xx proves nothing, so the receipts stay and the batch is asked again after a backoff
      const ok = answer.status === 200 || answer.status === 410 || code === "already_deleted"
        || (answer.status >= 200 && answer.status < 300 && readOperation(answer.body).status === "already_deleted");
      if (!ok) {
        const at = this.now();
        updateFluxForget(db, row, { attempts: row.attempts + 1, nextAt: at + backoff(FORGET_BACKOFF_MS, row.attempts, SLOW_MS), lastStatus: answer.status });
        return;
      }
      dropFluxReceipts(db, row, ids);
    }
    const at = this.now();
    updateFluxForget(db, row, { nextAt: at + FALLBACK_MS, lastStatus: status, fallbackAt: at });
    this.log(`[flux] memory-forget fallback status=${status}`);
  }
}
