// A send the person has made is theirs until the server has acknowledged it.
//
// A draft owns its words while the outbox carries its delivery. Undrafted
// calls and manual retries use the outbox and the composer's failed-send list
// as their durable handoff. Every POST keeps the sendId the server dedupes.

import type { ResendAction, SendActionTarget, ScopedTurnStop } from "../../shared/help-turn-state";
import type { Attachment } from "@/lib/composer-attachments";
import { t } from "@/lib/i18n";
import { draftAllowed, forgetDeletedDrafts, sendBelongsTo, type DeletedDraftOwner, OLD_OUTBOX_KEY, OUTBOX_KEY, unsignedRow, unclaimedKeptSend, writeUndraftedOutbox, type claimKeptLines, type KeptSendWords } from "../lib/drafts";

export interface OutboxDraft {
  /** Delivery resumed after sign-in must pass the same Forget checks as a retry. */
  automatic?: boolean;
  draftId: string;
  /** This press of Send (lib/drafts.ts): a failure is about (sendId, attemptId), an ack about the sendId alone. */
  attemptId: string;
  text: string;
  requestText: string;
  attachments: Attachment[];
  channelMode?: "chat" | "goal";
  replyToId?: string;
}

/** The Post in… pick a 1:1 send carries (server parsePostPick). */
export interface VenuePostPick { venueId: string; venueThreadId?: string }

/** What a waiting job's press connected (server PressedStart): the server sends it only while the chat runs on exactly that.
 *  `own`: the person's own Send of a calendar job, held to the calendar's Flux Router account alone. */
export interface PressedStart { way?: string; account?: string | null; flux?: string; own?: true }

/** The pick's fields for a send body: absent when there is no pick. */
export function venuePostBody(entry: { postTo?: VenuePostPick; quoteMessageId?: string }): { postTo?: VenuePostPick; quoteMessageId?: string } {
  if (!entry.postTo || typeof entry.postTo.venueId !== "string" || !entry.postTo.venueId) return {};
  return { postTo: entry.postTo, ...(entry.quoteMessageId ? { quoteMessageId: entry.quoteMessageId } : {}) };
}

export interface OutboxEntry {
  level?: Promise<void>;
  questionHandle?: string;
  sendId: string;
  kind: "bot" | "group";
  botId?: string;
  groupId?: string;
  threadId: string;
  /** The exact text posted (attachment references included). */
  text: string;
  replyToId?: string;
  /** VENUE-POST-1017: the owner's Post in… pick and the bot reply it quotes; posted with the send, never changed by a retry. */
  postTo?: VenuePostPick;
  quoteMessageId?: string;
  pressed?: PressedStart;
  mode?: "chat" | "goal";
  responderId?: string;
  defaultResponder?: import("../../shared/group-responder.ts").GroupDefaultResponder;
  draft?: OutboxDraft;
  /** Set by the chip's Send again: the server runs a restore-held send only on this. */
  resend?: true;
  /** Persist the exact v1 action before its first request. sendId is its replacement identity. */
  sendAction?: ResendAction;
  /** DESIGN-FENCEPOST-1216 delayed D7: a chat resend row's Send again, by the row's id only (`text` is empty; the server reads the words). */
  resendNote?: string;
  /** Help runs as one isolated owner turn, including after reload. */
  noSteer?: boolean;
  /** TEACH-ENTRY D9.2: this client drew a Teach card under the message; the server adds its note only on its own match. */
  teachCard?: true;
  /** Maintenance never expires an acknowledged local save. */
  indexing?: boolean;
  /** Scope kept words and undrafted Help/actions to the originating owner. */
  account?: string;
  keep?: KeptSendWords;
  givenUp?: true;
  retireLine?: true;
  /** The restore generation the chip carried: Send again presents it, and the server runs a held send only for the newest restore's. */
  restoreGen?: string;
  /** The stop token the chip carried: the server runs a stopped send only for a press made after that Stop. */
  stopGen?: string;
  /** Minted fresh by the press; an automatic retry of this entry replays it, so it never runs anything the press did not. */
  actionId?: string;
  /** A 1.0.4 entry whose `draft` this outbox stripped (lib/drafts.ts C1): the draft it was sent from, so its settle still
   * clears those words (or their record) and a later migration still takes its pin. Never posted. */
  legacyDraft?: { draftId: string; fp: string; replyToId?: string };
  /** H211 (b2) C2: the Forget stamp the page held at this entry's press (lib/forget-stamp.ts). An automatic attempt goes only while the
   *  server still answers it; never written later, never re-stamped. Absent: no automatic attempt (D2). */
  forgetStamp?: string;
  at: number;
  attempts: number;
}

type OutboxStorage = Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem">>;

/** How a send ended, for its draft record (lib/drafts.ts section 4). */
export type SendOutcome = "acked" | "refused" | "failed" | "cancelled";

/** The draft records (lib/drafts.ts draftJournal): a drafted entry lives in its record, never in the outbox key. */
export interface OutboxJournal {
  entries(): OutboxEntry[];
  publish?(entry: OutboxEntry): boolean;
  classify?(entry: { sendId: string; draft?: { draftId?: unknown } }): "record" | "undrafted";
  holds(entry: OutboxEntry): boolean;
  settle(entry: OutboxEntry, outcome: SendOutcome): Promise<boolean>;
  bump(entry: OutboxEntry): Promise<void>;
  /** Calls `settle` once, when attempt (sendId, attemptId) is no longer its record's send in flight (any tab). */
  watch?(entry: OutboxEntry, settle: (outcome: SendOutcome | "gone") => void): () => void;

}

/** Unresolved sends the outbox holds. Every entry here is unresolved (a resolved one
 * has already left), so past this a new send is refused and its words stay in the
 * composer; nothing the person already sent is ever evicted. */
export const MAX_OUTBOX_ENTRIES = 50;
/** One POST (and the settings wait before it) may take this long before it is abandoned and retried. */
export const ATTEMPT_TIMEOUT_MS = 45_000;
/** After this long without any answer the send is given back to the person to resend. */
export const OUTBOX_GIVE_UP_MS = 10 * 60 * 1000;
/** An attempt out longer than this, or a send waiting to retry after a network failure or a timed-out attempt, reads as a slow connection. */
export const SLOW_AFTER_MS = 8_000;
/** The server found the chat on another way or account than the one pressed, or none it could prove. */
export const isStartChanged = (error: unknown): boolean => (error as { body?: { code?: unknown } } | null)?.body?.code === "start_changed";
const RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

function isEntry(value: unknown): value is OutboxEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  const keep = e.keep as Partial<KeptSendWords> | undefined;
  return (e.account === undefined || (typeof e.account === "string" && !!e.account)) && typeof e.sendId === "string" && (e.kind === "bot" || e.kind === "group") && typeof e.threadId === "string"
    && typeof e.text === "string" && typeof e.at === "number" && typeof e.attempts === "number"
    && (e.kind === "bot" ? typeof e.botId === "string" : typeof e.groupId === "string")
    && (e.forgetStamp === undefined || typeof e.forgetStamp === "string")
    && (keep === undefined || (keep && typeof keep.draftId === "string" && typeof keep.text === "string"
      && (e.account === undefined || (typeof e.account === "string" && !!e.account))
      && (keep.channelMode === undefined || keep.channelMode === "chat" || keep.channelMode === "goal")
      && (keep.responderId === undefined || typeof keep.responderId === "string")
      && (keep.claimPermit === undefined || typeof keep.claimPermit === "string")
      && (keep.lineAccount === undefined || typeof keep.lineAccount === "string")));
}

function readUndraftedOutbox(storage: OutboxStorage | undefined): OutboxEntry[] | undefined {
  let raw: string | null;
  try { raw = storage?.getItem(OUTBOX_KEY) ?? null; } catch { return undefined; }
  try {
    const parsed: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed) && parsed.every(isEntry) ? parsed : undefined;
  } catch { return undefined; }
}

/** H211 (b2) H1: whether this device's undrafted outbox still holds `sendId` (a Help Ask's send). Unreadable storage answers true (hold). */
export function outboxHoldsSend(sendId: string): boolean {
  let storage: OutboxStorage | undefined;
  try { storage = typeof localStorage === "undefined" ? undefined : localStorage; } catch { return true; }
  const entries = readUndraftedOutbox(storage);
  return entries === undefined || entries.some((entry) => entry.sendId === sendId);
}

export function isHelpOrResend(entry: OutboxEntry) {
  // fencefix1 item 6: a reference-only Send again (delayed D7) carries its account the same way
  return entry.noSteer || entry.sendAction || entry.resend || !!entry.resendNote;
}

/** Every id the server lists a send by: a legacy Send again is listed as r-<actionId> (server/send-store.ts:735). */
export function listedSendIds(entry: OutboxEntry): string[] {
  return entry.resend && entry.actionId && !entry.sendAction ? [entry.sendId, `r-${entry.actionId}`] : [entry.sendId];
}

export function createOutbox(
  storage: OutboxStorage | undefined,
  journal?: OutboxJournal,
  account?: () => string | undefined,
  kept?: { allowed: (account: string | undefined, at: number) => boolean; matches?: (account: string | undefined) => boolean; claimAccount?: () => string | undefined; changed: () => void; lock: <T>(run: () => T) => Promise<T> },
) {
  // Unavailable writes and sends awaiting a lower level live here. A tab's copy of a stored entry never goes back to disk.
  const memory = new Map<string, OutboxEntry | null>();
  const read = () => readUndraftedOutbox(storage);
  // Only the original array can be written back. An old tab may have appended rows since list().
  const oldRows = (): unknown[] | undefined => {
    try {
      const rows: unknown = JSON.parse(storage?.getItem(OLD_OUTBOX_KEY) ?? "[]");
      return Array.isArray(rows) ? rows : undefined;
    } catch { return undefined; }
  };
  const eligible = (row: unknown): row is OutboxEntry => !unsignedRow(row) && isEntry(row) && !row.keep;
  const replaceOld = (sendId: string, change?: (row: OutboxEntry) => OutboxEntry): boolean => {
    const rows = oldRows();
    if (!storage || !rows) return false;
    const index = rows.findIndex(row => eligible(row) && row.sendId === sendId && visible(row));
    if (index < 0) return true;
    if (change) rows[index] = change(rows[index] as OutboxEntry);
    else rows.splice(index, 1);
    try { storage.setItem(OLD_OUTBOX_KEY, JSON.stringify(rows)); return true; }
    catch { return false; }
  };
  const lookup = (entries: OutboxEntry[] | undefined, sendId: string) =>
    memory.has(sendId) ? memory.get(sendId) ?? undefined : entries?.find(entry => entry.sendId === sendId);
  const lock = <T>(run: () => T): T | Promise<T> => kept ? kept.lock(run) : run();
  const indexKey = `${OUTBOX_KEY}:indexing`;
  const heldIndex = (): string[] => {
    try { const value: unknown = JSON.parse(storage?.getItem(indexKey) ?? "[]"); return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : []; }
    catch { return []; }
  };
  const canRetain = (entry: OutboxEntry) => entry.draft || "displayCommand" in entry
    ? !!entry.account && entry.account === account?.() && draftAllowed(entry.account, entry.at)
    // A signed Help Ask or Send again from before its account's sign-out fence never posts, even before restart cleanup deletes it.
    : !(entry.keep || (entry.account && isHelpOrResend(entry))) || (kept?.allowed(entry.account, entry.at) ?? true);
  // A change of profile hides a send without revoking its owner's durable copy.
  const allowed = (entry: OutboxEntry) => {
    if (!canRetain(entry)) return false;
    if (entry.level && !entry.account && account?.()) return false;
    if (entry.account) return kept?.matches ? kept.matches(entry.account) : entry.account === account?.();
    return !isHelpOrResend(entry) || !account?.();
  };
  const visible = (entry: OutboxEntry) => allowed(entry)
    && (!!entry.account || !entry.keep || (!kept?.claimAccount?.() && unclaimedKeptSend(storage, entry)));
  const all = (): OutboxEntry[] => {
    const held = heldIndex();
    const records = (journal?.entries() ?? []).filter(canRetain).map(e => held.includes(e.sendId) ? { ...e, indexing: true } : e);
    const active = [...(read() ?? []).filter(entry => !memory.has(entry.sendId)), ...[...memory.values()].filter(entry => entry !== null)];
    const ids = new Set(records.map(e => e.sendId));
    const old = (oldRows() ?? []).filter(eligible).filter(row => !active.some(e => e.sendId === row.sendId));
    return [...[...active, ...old].filter(entry => visible(entry) && !ids.has(entry.sendId)), ...records];
  };
  const sameAttempt = (first?: OutboxEntry, second?: OutboxEntry) =>
    first?.at === second?.at && first?.account === second?.account
    && first?.givenUp === second?.givenUp && first?.retireLine === second?.retireLine;
  const update = (entries: OutboxEntry[] | undefined, sendId: string, entry: OutboxEntry | null, durable = false): boolean => {
    const fresh = readUndraftedOutbox(storage);
    const before = entries?.find(item => item.sendId === sendId);
    const current = fresh?.find(item => item.sendId === sendId);
    if ((entry?.keep || before?.keep || current?.keep) && !sameAttempt(before, current)) return false;
    if (entry && !canRetain(entry)) return false;
    // Replace in place and preserve every other send as it is in storage.
    const next = fresh && (current
      ? fresh.flatMap(item => item.sendId !== sendId ? [item] : entry ? [entry] : [])
      : entry ? [...fresh, entry] : fresh);
    const written = Boolean(next && writeUndraftedOutbox(storage, next));
    if (written) memory.delete(sendId);
    else if (!durable) memory.set(sendId, entry);
    kept?.changed();
    return written;
  };
  const remove = (sendId: string, durable = false, expected?: OutboxEntry): boolean => {
    const entries = read();
    const current = entries?.find(item => item.sendId === sendId);
    if (expected?.level && expected.keep && current?.givenUp) expected = { ...expected, givenUp: true };
    if (expected && current && !sameAttempt(current, expected)) return false;
    if (entries && !current) {
      if (memory.delete(sendId) || expected?.keep || (expected && "displayCommand" in expected)) return true;
      return replaceOld(sendId);
    }
    return update(entries, sendId, null, durable);
  };
  const discardKept = (entry: OutboxEntry): void => {
    if (remove(entry.sendId, true, entry)) return;
    const entries = readUndraftedOutbox(storage);
    if (!entries || !storage?.removeItem || !sameAttempt(entries.find(item => item.sendId === entry.sendId), entry)) return;
    const remainder = entries.filter(item => item.sendId !== entry.sendId);
    try { storage.removeItem(OUTBOX_KEY); } catch { return; }
    memory.delete(entry.sendId);
    const fresh = readUndraftedOutbox(storage);
    const missing = remainder.filter(item => !fresh?.some(current => current.sendId === item.sendId));
    if (!fresh || !writeUndraftedOutbox(storage, [...fresh, ...missing])) {
      for (const item of missing) if (!memory.has(item.sendId) && canRetain(item)) memory.set(item.sendId, item);
    }
    kept?.changed();
  };
  const currentKept = (entry: OutboxEntry): OutboxEntry | undefined => {
    const current = lookup(read(), entry.sendId);
    if (current?.keep && current.at === entry.at && (!entry.account || current.account === entry.account) && canRetain(current)) return current;
  };
  return {
    lock,
    allowed,
    list: (): OutboxEntry[] => all(),
    has: (sendId: string): boolean => all().some((entry) => entry.sendId === sendId),
    forgetDeleted(owner: DeletedDraftOwner) {
      for (const [id, entry] of memory) if (entry && sendBelongsTo(entry, owner)) memory.delete(id);
      return forgetDeletedDrafts(owner, storage);
    },
    purgeSignedOut(): void {
      for (const [id, entry] of memory) if (entry && (entry.keep || "displayCommand" in entry) && !canRetain(entry)) memory.delete(id);
    },
    currentKept,
    claimKept(claim: (entry: OutboxEntry) => OutboxEntry | null): void {
      const entries = readUndraftedOutbox(storage);
      const take = (entry: OutboxEntry) => canRetain(entry) ? claim(entry) : null;
      if (entries?.some(entry => entry.keep && !entry.account)) {
        const next = entries.map(entry => entry.keep && !entry.account ? take(entry) : entry);
        writeUndraftedOutbox(storage, next.filter(entry => entry !== null));
      }
      for (const [id, entry] of memory) {
        if (!entry?.keep || entry.account) continue;
        const next = take(entry);
        if (next) memory.set(id, next);
        else memory.delete(id);
      }
      kept?.changed();
    },
    claimAccount: () => kept?.claimAccount?.(),
    markKept(entry: OutboxEntry, marker: "givenUp" | "retireLine"): boolean {
      const entries = read();
      if (!entries) return false;
      const current = lookup(entries, entry.sendId);
      if (!current?.keep || current.at !== entry.at || current.account !== entry.account || !canRetain(current)) return true;
      if (current[marker]) return true;
      // A retirement only needs enough information to remove the source line.
      const next = marker === "retireLine"
        ? { ...current, text: "", keep: { draftId: current.keep.draftId, text: "", lineAccount: current.keep.lineAccount, claimPermit: current.keep.claimPermit }, retireLine: true as const }
        : { ...current, givenUp: true as const };
      if (current.level || (memory.has(entry.sendId) && !entries.some(item => item.sendId === entry.sendId))) {
        memory.set(entry.sendId, next);
        kept?.changed();
        return true;
      }
      return update(entries, entry.sendId, next, marker === "givenUp");
    },
    /** Help/actions and kept words need durable admission. Other undrafted sends still work in memory. */
    add(entry: OutboxEntry): "ok" | "full" | "gone" | "unavailable" {
      if (entry.draft && journal) return canRetain(entry) && journal.holds(entry) ? "ok" : "gone";
      const entries = read();
      if (!canRetain(entry) || (entry.keep && lookup(entries, entry.sendId))) return "gone";
      const old = (oldRows() ?? []).filter(eligible);
      const ids = new Set([...(entries ?? []).map(item => item.sendId), ...memory.keys(), ...old.map(item => item.sendId)]);
      ids.delete(entry.sendId);
      if ([...ids].filter(id => lookup(entries, id) || old.some(item => item.sendId === id)).length >= MAX_OUTBOX_ENTRIES) return "full";
      if (entry.level) {
        // A call has no typed draft. A restart can recover its words, but cannot replay them.
        if (entry.keep && !update(entries, entry.sendId, { ...entry, level: undefined, givenUp: true }, true)) return "unavailable";
        memory.set(entry.sendId, entry);
        return "ok";
      }
      const durable = Boolean(entry.keep || entry.sendAction || entry.noSteer || "displayCommand" in entry);
      return update(entries, entry.sendId, entry, durable) || !durable ? "ok" : "unavailable";
    },
    publish(entry: OutboxEntry): boolean {
      if (!allowed(entry)) return false;
      if (entry.draft) return journal?.publish?.(entry) === true;
      if (memory.get(entry.sendId) !== entry) return false;
      const entries = read();
      const stored = entries?.find(item => item.sendId === entry.sendId);
      if (stored && (!entry.keep || !sameAttempt(stored, { ...entry, givenUp: true }))) return false;
      return update(entries, entry.sendId, { ...entry, level: undefined }, true);
    },
    remove,
    discardKept,
    inRecord: (entry: OutboxEntry): boolean => Boolean(entry.draft && journal),
    settle(entry: OutboxEntry, outcome: SendOutcome): boolean {
      try { storage?.setItem(indexKey, JSON.stringify(heldIndex().filter(id => id !== entry.sendId))); } catch { /* harmless retained deadline marker */ }
      if (entry.draft && journal) { void journal.settle(entry, outcome); return true; }
      // A legacy entry leaves only once its draft has taken the outcome.
      return remove(entry.sendId, Boolean(entry.keep), entry);
    },
    watch(entry: OutboxEntry, settle: (outcome: SendOutcome | "gone") => void): () => void {
      return entry.draft && journal?.watch ? journal.watch(entry, settle) : () => {};
    },
    holdForIndex(entry: OutboxEntry): void {
      if (!canRetain(entry)) return;
      if (!entry.draft && !lookup(read(), entry.sendId)) {
        replaceOld(entry.sendId, row => ({ ...row, indexing: true }));
        return;
      }
      const held = heldIndex();
      try { storage?.setItem(indexKey, JSON.stringify([...new Set([...held, entry.sendId])])); } catch { /* the journal still holds the send */ }
      const entries = read();
      const current = lookup(entries, entry.sendId);
      if (current && canRetain(current)) update(entries, entry.sendId, { ...current, indexing: true }, Boolean(current.keep));
    },
    bump(entry: OutboxEntry): void {
      if (entry.draft && journal) { void journal.bump(entry); return; }
      const entries = read();
      const current = lookup(entries, entry.sendId);
      if (!current) { replaceOld(entry.sendId, row => ({ ...row, attempts: row.attempts + 1 })); return; }
      if (current.level) { memory.set(entry.sendId, { ...current, attempts: current.attempts + 1 }); return; }
      if (canRetain(current) && !current.retireLine && !current.givenUp) {
        update(entries, entry.sendId, { ...current, attempts: current.attempts + 1 }, Boolean(current.keep));
      }
    },
  };
}

export type Outbox = ReturnType<typeof createOutbox>;

/** The server's "the database is locked for a moment" answer is a 503 with code DATABASE_BUSY and a Retry-After. This matches
 * the code OR any 503 (a gateway's own 503 carries no code). Only isDatabaseBusyAnswer below is strict about the code. */
export function isBusyRefusal(error: unknown): boolean {
  const e = error as { status?: unknown; body?: { code?: unknown } } | null;
  if (isReadOnlyRefusal(error) || isUnconfirmedSend(error) || isDiskFullRefusal(error)) return false;
  return e?.body?.code === "DATABASE_BUSY" || e?.status === 503;
}
/** The server could not record whether this send went out (index.ts unconfirmedSendError). The person is told on the first answer, never after
 * a quiet repeat. The send keeps its id: the draft's own check, and the next press of Send, ask the server about that same send. */
export function isUnconfirmedSend(error: unknown): boolean {
  return (error as { body?: { code?: unknown } } | null)?.body?.code === "send_unconfirmed";
}
/** A read-only start's refusal (boot tolerance G1): the server says retryable:false because nothing is admitted again in that process. It is a
 * refusal the server meant, so it is never repeated and the person sees the server's words (the owner copy) on the first answer. */
export function isReadOnlyRefusal(error: unknown): boolean {
  const body = (error as { body?: { code?: unknown; retryable?: unknown } } | null)?.body;
  return body?.code === "DATABASE_BUSY" && body.retryable === false;
}
/** The server could not record the send because the disk is full (server/index.ts busyJson). Only the owner can cure that, so the send ends
 * here: they read the disk sentence at once and the words are theirs again. Their next Send carries the same send id, so it is sent once. */
export function isDiskFullRefusal(error: unknown): boolean {
  return (error as { body?: { reason?: unknown } } | null)?.body?.reason === "disk-floor";
}
/** The server's own busy answer and nothing else: the body names DATABASE_BUSY. A settings write or a delete is repeated only
 * on this (api(), store.tsx); any other 503 (a failed save, a gateway) is the answer the person sees, on the first try. */
export function isDatabaseBusyAnswer(error: unknown): boolean {
  return (error as { body?: { code?: unknown } } | null)?.body?.code === "DATABASE_BUSY" && !isReadOnlyRefusal(error);
}
/** How long to wait before repeating a send that met a busy answer: its Retry-After (seconds, in the body), at least a second, at most five. */
export function busyRetryDelayMs(error: unknown): number {
  const seconds = Number((error as { body?: { retryAfterSeconds?: unknown } } | null)?.body?.retryAfterSeconds);
  return Math.min(5_000, Math.max(1_000, Number.isFinite(seconds) ? seconds * 1_000 : 1_000));
}
/** Repeats `run` (a request that carries its own send id) while the server answers busy, a few times; any other outcome is returned or thrown as it is. */
export async function retryWhileBusy<T>(run: () => Promise<T>, options: { tries?: number; wait?: (ms: number) => Promise<void> } = {}): Promise<T> {
  const tries = options.tries ?? 4, wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try { return await run(); }
    catch (error) {
      // api() synthesizes a 503 for a different responder. Never replay a write to it.
      if ((error as { reconnecting?: boolean } | null)?.reconnecting) throw error;
      if (!isBusyRefusal(error) || attempt >= tries) throw error;
      await wait(busyRetryDelayMs(error));
    }
  }
}

/** Methods whose repeat changes nothing a first run did not: a delete, a settings PUT or PATCH. api() repeats these on a busy answer; any other
 *  method is tried once (a POST repeats only where it carries its own sendId: the sends and deliverEdit). */
const IDEMPOTENT_WRITES: ReadonlySet<string> = new Set(["PUT", "PATCH", "DELETE"]);
export function busyRetriesFor(method: string | undefined): number { return IDEMPOTENT_WRITES.has((method ?? "GET").toUpperCase()) ? 4 : 1; }
/** How long an edit may stay unanswered, busy repeats included, before the editor gets its words back. */
export const EDIT_DEADLINE_MS = 20_000;
/** An edit of a sent message: posted under ONE sendId for every repeat (the server answers a repeat of an edit it already forked with that fork,
 *  never a second fork), repeated while the server answers busy (Retry-After, a few times), all within `deadlineMs` (EDIT_DEADLINE_MS). The
 *  editor keeps the words until `onSent`; on a failure or the deadline `onFailed` runs and the words are still the caller's to put back in the
 *  editor. Exactly one of them runs, once. `signal` is the person's Cancel: the delivery stops (its request is aborted, no more repeats) and
 *  neither hook runs, since the caller already gave the words back. */
export function deliverEdit(
  post: (sendId: string, signal: AbortSignal) => Promise<unknown>,
  hooks: { sendId: string; onSent?: () => void; onFailed: (error: unknown) => void },
  options: { tries?: number; wait?: (ms: number) => Promise<void>; deadlineMs?: number; setTimer?: (fn: () => void, ms: number) => () => void; signal?: AbortSignal } = {},
): Promise<void> {
  const stop = new AbortController();
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => { const id = setTimeout(fn, ms); return () => clearTimeout(id); });
  return new Promise<void>((resolve) => {
    let settled = false;
    let cancelDeadline: () => void = () => {};
    const onCancel = () => settle();
    function settle(outcome?: () => void): void {
      if (settled) return;
      settled = true;
      cancelDeadline();
      options.signal?.removeEventListener("abort", onCancel);
      stop.abort();
      try { outcome?.(); } finally { resolve(); }
    }
    if (options.signal?.aborted) { settle(); return; }
    options.signal?.addEventListener("abort", onCancel, { once: true });
    cancelDeadline = setTimer(() => settle(() => hooks.onFailed(Object.assign(new Error(attemptTimedOutSentence()), { status: 408 }))), options.deadlineMs ?? EDIT_DEADLINE_MS);
    retryWhileBusy(() => (stop.signal.aborted ? Promise.reject(new Error("edit stopped")) : post(hooks.sendId, stop.signal)), options)
      .then(() => settle(() => hooks.onSent?.()), (error: unknown) => settle(() => hooks.onFailed(error)));
  });
}

/** H211 (b2) C3: the transport's check found a Forget since the press, or could not tell (no stamp, another answer): no request was made. */
export class ForgetStampHeld extends Error {
  readonly forgetHeld = true;
  // today's give-up words: a held send ends as the give-up ends (D2), no new copy
  constructor() { super(t("send.timedOut")); }
}
export const isForgetStampHeld = (error: unknown): boolean => (error as { forgetHeld?: unknown } | null)?.forgetHeld === true;
/** C3 no answer (network, abort, a 5xx, a null stamp): a failed attempt with no HTTP status, as a dropped network is, with today's words. */
export const forgetStampUnanswered = (): Error & { forgetUnanswered: true } => Object.assign(new Error(t("send.timedOut")), { forgetUnanswered: true as const });
export const isForgetStampUnanswered = (error: unknown): boolean => (error as { forgetUnanswered?: unknown } | null)?.forgetUnanswered === true;

/** A refusal the server meant: retrying the same words cannot succeed. */
export function isDefinitiveFailure(error: unknown): boolean {
  if (isReadOnlyRefusal(error) || isUnconfirmedSend(error) || isDiskFullRefusal(error)) return true;
  if (isBusyRefusal(error)) return false;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429;
}

/** How long a message waits for the answer to the one sent before it in the same chat. */
const ORDER_WAIT_MS = 2_000;

export interface DeliveryHooks {
  /** The server answered; `body` is its receipt. */
  onReceipt?: (entry: OutboxEntry, body: any) => void;
  /** A definitive refusal, or the give-up. Return true when handled; otherwise the default recovery runs. */
  onFailed?: (entry: OutboxEntry, error: unknown) => boolean | void;
  /** The attempt was settled elsewhere before it started (another tab, a delete): nothing to show, nothing restored. */
  onGone?: (entry: OutboxEntry) => void;
  onIndexing?: (entry: OutboxEntry) => void;
}

export interface DeliveryDeps {
  outbox: Outbox;
  keepWords?: (entry: OutboxEntry, hold: () => void) => boolean | Promise<boolean>;
  claimKeptLines?: typeof claimKeptLines;
  retireLine?: (entry: OutboxEntry) => boolean;
  hasKeptFailure?: (entry: OutboxEntry) => boolean | null;
  /** `signal` aborts when the attempt times out. `automatic`: not the press's own attempt (a retry timer, a reconcile), so the transport
   *  checks the entry's Forget stamp as its last step (H211 (b2) C3) and throws a ForgetStampHeld or a no-answer error instead of posting. */
  post: (entry: OutboxEntry, signal?: AbortSignal, automatic?: boolean) => Promise<any>;
  /** H211 (b2) C2: the Forget stamp held at a press, written onto an entry not in a draft record (a record's entry got it at its press). */
  pressStamp?: () => string | undefined;
  /** What became of a waiting job (GET /api/sends) as the receipt it stands for, if it has one. */
  became?: (entry: OutboxEntry, signal: AbortSignal) => Promise<object | undefined>;
  pendingLevel?: (threadId: string) => Promise<void> | undefined;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  /** The line shows as "Sending" until a receipt or a failure. */
  showSending: (entry: OutboxEntry) => void;
  settleSending: (entry: OutboxEntry) => void;
  /** Tells the person about a definitive failure of an UNDRAFTED send with nobody to tell. A drafted send's words
   * are still in its box (its record), so nothing is recovered for it. */
  recover: (entry: OutboxEntry, error: unknown) => void;
  receipt: (entry: OutboxEntry, body: any) => void;
  /** The server shows this send as a refused chip: every local copy of its words (restored draft, retry
   * lists, frozen composer) gives way to the chip. Runs after the composer callback is settled. */
  releaseRefused?: (sendId: string, entry?: OutboxEntry) => void;
  /** Starts the per-attempt clock; returns its cancel. Defaults to setTimeout. */
  attemptTimer?: (fn: () => void, ms: number) => () => void;
  /** Called whenever `slow()` may have changed (an attempt started or ended, a retry was scheduled or began). */
  onSlowChange?: () => void;
  attemptTimeoutMs?: number;
}

/** Spelled in the person's language when the error is made (locale pack keys send.outboxFull, send.timedOut). */
export const outboxFullSentence = (): string => t("send.outboxFull");
const attemptTimedOutSentence = (): string => t("send.timedOut");

type KnownSends = { messageSendIds: ReadonlySet<string>; pendingSendIds: ReadonlySet<string>; refusedSendIds?: ReadonlySet<string> };

export function createSendDelivery(rawDeps: DeliveryDeps) {
  // Every change to the outbox goes through here, so the slow state is re-announced from the ONE place the outbox
  // changes: a send that leaves by an ack, a refusal, a give-up, a delete or another tab can never leave it stuck, not
  // even while its POST is still out (that attempt no longer stands for anything the person is waiting on). The one
  // exception is a superseded send: its resend waits for that POST, so the person still waits too.
  const outboxChanged = (sendId: string) => { retryWaiting.delete(sendId); if (!superseded.has(sendId)) startedAt.delete(sendId); notifySlow(); };
  const rawOutbox = rawDeps.outbox;
  const deps: DeliveryDeps = {
    ...rawDeps,
    outbox: {
      ...rawOutbox,
      remove: (...args) => { const removed = rawOutbox.remove(...args); outboxChanged(args[0]); return removed; },
      settle: (entry, outcome) => { const settled = rawOutbox.settle(entry, outcome); outboxChanged(entry.sendId); return settled; },
      watch: (entry, settle) => rawOutbox.watch(entry, (outcome) => { outboxChanged(entry.sendId); settle(outcome); }),
    },
  };
  const withOutbox = deps.outbox.lock;
  let claimPending = false;
  const waitingForList = new Set<string>();
  const inFlight = new Set<string>();
  /** When each in-flight attempt began, and the sends waiting to retry after a network or server error (not a refusal). */
  const startedAt = new Map<string, number>();
  const retryWaiting = new Set<string>();
  const notifySlow = () => { try { deps.onSlowChange?.(); } catch { /* a listener must not break delivery */ } };
  const indexing = new Set<string>();
  const hooksFor = new Map<string, DeliveryHooks>();
  /** Send ids the server refused (it shows a chip). Remembered even while a POST is in flight, so that POST
   * failing later is not retried by itself: only the chip's Send again resends. */
  const refusedByServer = new Set<string>();
  const ackedWhilePosting = new Set<string>();
  /** Send ids whose in-flight POST was replaced by a resubmission: that POST's outcome only cleans up. */
  const superseded = new Set<string>();
  /** At most one resubmission per send id waits for the in-flight POST of the same id to end. */
  const queued = new Map<string, { entry: OutboxEntry; hooks: DeliveryHooks; resolve: () => void }>();
  const REFUSED = () => Object.assign(new Error("refused by server"), { status: 409 });

  /** Every composer hook set is settled exactly once (receipt OR failure), however many paths reach it. */
  const once = (hooks: DeliveryHooks): DeliveryHooks => {
    let settled = false;
    return {
      onIndexing: (e) => { if (!settled) hooks.onIndexing?.(e); },
      onReceipt: (e, body) => { if (settled) return; settled = true; hooks.onReceipt?.(e, body); },
      onFailed: (e, err) => { if (settled) return true; settled = true; return hooks.onFailed?.(e, err); },
      onGone: (e) => { if (settled) return; settled = true; hooks.onGone?.(e); },
    };
  };
  /** The entry each in-flight POST was started with (its attempt id included). Every outcome of that POST settles
   * this captured attempt, never whatever the outbox holds by then (a Send again may have installed a newer one). */
  const posting = new Map<string, OutboxEntry>();
  /** By chat: settles when the last message posted to it is answered. The next one goes out after that, so two quick messages reach the server in
   * the order they were sent also while a database lock blocks it; it waits at most ORDER_WAIT_MS from the moment that one went out, not while that one
   * still waited itself, so a third never overtakes a second, and a send without an answer never holds the chat. */
  const answering = new Map<string, { sendId: string; answered: Promise<unknown> }>();
  function postInOrder(entry: OutboxEntry, signal: AbortSignal, press: boolean): Promise<any> {
    if (entry.sendAction) return deps.post(entry, signal, !press);
    const last = answering.get(entry.threadId);
    const ahead = last && last.sendId !== entry.sendId ? last.answered : undefined; // a message never waits for its own earlier try
    // held back: a Forget may have come since the press, so it goes out under both Forget checks, as an automatic try does; without a stamp from the
    // press nobody can tell, and it is not sent (its words stay with the owner)
    const out = ahead ? ahead.then(() => { signal.throwIfAborted(); return deps.post(entry, signal, true); }) : deps.post(entry, signal, !press);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered: Promise<unknown> = Promise.race([out.then(() => {}, () => {}), Promise.resolve(ahead).then(() => new Promise<void>((resolve) => { timer = setTimeout(resolve, ORDER_WAIT_MS); }))])
      .then(() => { clearTimeout(timer); if (answering.get(entry.threadId)?.answered === answered) answering.delete(entry.threadId); });
    answering.set(entry.threadId, { sendId: entry.sendId, answered });
    return out;
  }
  /** Every "Sending" line this delivery shows, until it settles (audit reads it, C4). */
  const sending = new Map<string, OutboxEntry>();
  /** Who pressed each Help or resend line in THIS tab ("" when unsigned), under every id the server lists it by. Never
   * released: another tab or the POST answer can retire the outbox entry before the matching list arrives. */
  const pressed = new Map<string, { threadId: string; owner: string }>();
  const listedIds = listedSendIds;
  const showSending = (entry: OutboxEntry) => { sending.set(entry.sendId, entry); deps.showSending(entry); };
  const settleSending = (entry: OutboxEntry) => { sending.delete(entry.sendId); deps.settleSending(entry); };
  /** Settlement watches of reconciled drafted attempts, by (sendId, attemptId) (C4). */
  const reconciledWatches = new Map<string, () => void>();
  /** A send reconcile (re)posts has no composer hooks, but its record can still be settled by another tab or a delete
   * while this tab's POST is out or waiting to retry: its Sending line settles then, as a submitted one's does (A7). */
  const watchReconciled = (entry: OutboxEntry) => {
    if (!entry.draft) return;
    const key = `${entry.sendId}\u0000${entry.draft.attemptId}`;
    if (reconciledWatches.has(key)) return;
    let settled = false;
    const stop = deps.outbox.watch(entry, () => {
      settled = true;
      reconciledWatches.delete(key);
      if (hooksFor.has(entry.sendId)) return; // a submit of this tab owns that line; its own watch settles it
      settleSending(entry);
    });
    if (!settled) reconciledWatches.set(key, stop);
  };
  /** A 2xx receipt whose body says the send was cancelled is a cancel, never an ack. */
  const receiptOutcome = (body: any): SendOutcome => body?.cancelled === true || body?.failure === "removed" ? "cancelled" : body?.failure ? "refused" : "acked";

  /** The sends whose person has read "not confirmed yet" since their last press: said once per press, on whichever attempt meets it. */
  const toldUnconfirmed = new Set<string>();

  const retryLater = (entry: OutboxEntry, error?: unknown) => {
    const delay = isIndexing(error) ? 5_000 : isBusyRefusal(error) ? busyRetryDelayMs(error) : RETRY_DELAYS_MS[Math.min(entry.attempts, RETRY_DELAYS_MS.length - 1)]!;
    const remaining = entry.level ? OUTBOX_GIVE_UP_MS - (deps.now() - entry.at) : delay;
    deps.setTimer(() => { void attempt(entry.sendId, false); }, Math.min(delay, remaining));
  };

  const settle = (entry: OutboxEntry, outcome: SendOutcome) => withOutbox(() => {
    if (!entry.keep) { deps.outbox.settle(entry, outcome); return entry; }
    const current = deps.outbox.currentKept(entry);
    if (!current) return;
    if (deps.retireLine?.(current) && deps.outbox.settle(current, outcome)) return current;
    deps.outbox.markKept(current, "retireLine");
    waitingForList.add(current.sendId);
    return current;
  });

  const finishFailed = async (entry: OutboxEntry, error: unknown) => {
    await withOutbox(async () => {
      if (!entry.keep) { deps.outbox.settle(entry, "failed"); return; }
      const active = deps.outbox.currentKept(entry);
      if (!active) return;
      // A restart during verification must not POST a failure whose line another tab overwrote.
      const written = await deps.keepWords?.(active, () => deps.outbox.markKept(active, "givenUp"));
      const current = deps.outbox.currentKept(active);
      if (!current || current.retireLine) return;
      if (written && deps.outbox.settle(current, "failed")) return;
      if (!deps.outbox.markKept(current, "givenUp")) deps.outbox.discardKept(current);
      else waitingForList.add(current.sendId);
    });
    settleSending(entry);
    const hooks = hooksFor.get(entry.sendId);
    hooksFor.delete(entry.sendId);
    if (!deps.outbox.allowed(entry)) return;
    const handled = hooks?.onFailed?.(entry, error);
    if (!entry.keep && handled !== true && !deps.outbox.inRecord(entry)) deps.recover(entry, error);
  };

  /** A confirmed chip owns the words even while the corresponding POST is still waiting. */
  const resolveRefused = (sendId: string): void => {
    refusedByServer.add(sendId);
    const posted = posting.get(sendId);
    const entry = posted && deps.outbox.allowed(posted) ? posted : deps.outbox.list().find(candidate => candidate.sendId === sendId);
    if (inFlight.has(sendId) && !entry?.keep) return;
    const hooks = hooksFor.get(sendId);
    hooksFor.delete(sendId);
    const done = (current = entry) => {
      if (entry) {
        settleSending(entry);
        hooks?.onFailed?.(entry, Object.assign(new Error("refused by server"), { status: 409 }));
      }
      deps.releaseRefused?.(sendId, current);
    };
    const retired = entry ? settle(entry, "refused") : undefined;
    if (retired instanceof Promise) void retired.then(done);
    else done(retired);
  };

  const acknowledgeKept = (sendId: string, receipt: object): void => {
    const posted = posting.get(sendId);
    const entry = posted && deps.outbox.allowed(posted) ? posted : deps.outbox.list().find(candidate => candidate.sendId === sendId);
    if (!entry?.keep || ackedWhilePosting.has(sendId) || refusedByServer.has(sendId)) return;
    if (inFlight.has(sendId)) ackedWhilePosting.add(sendId);
    const hooks = hooksFor.get(sendId);
    hooksFor.delete(sendId);
    const done = () => {
      settleSending(entry);
      hooks?.onReceipt?.(entry, receipt);
    };
    const retired = settle(entry, "acked");
    if (retired instanceof Promise) void retired.then(done);
    else done();
  };

  /** A waiting job is posted once, by its press. A Stop may have come since, so a later try only asks what became of it. */
  const askAfter = async (entry: OutboxEntry, signal: AbortSignal): Promise<object> => {
    const receipt = await deps.became?.(entry, signal);
    if (!receipt) throw Object.assign(new Error(t("send.timedOut")), { status: 409, body: { code: "start_changed" } });
    return receipt;
  };

  /** `press`: the press's own first attempt (start); every other attempt is automatic (H211 (b2) C3). `first`: no attempt came before it. */
  async function attempt(sendId: string, press: boolean, first = false): Promise<void> {
    const entry = deps.outbox.list().find((candidate) => candidate.sendId === sendId);
    if (inFlight.has(sendId)) return;
    if (!entry) {
      outboxChanged(sendId);
      // Settled elsewhere while this retry waited (C4): a Sending line still shown for it settles now.
      const shown = sending.get(sendId);
      if (shown) settleSending(shown);
      return;
    }
    inFlight.add(sendId);
    posting.set(sendId, entry);
    startedAt.set(sendId, deps.now());
    retryWaiting.delete(sendId);
    // Its own timer, not deps.setTimer: that one is the retry schedule.
    const slowTick = deps.onSlowChange ? setTimeout(notifySlow, SLOW_AFTER_MS + 1) : undefined;
    const controller = new AbortController();
    let cancelTimer: () => void = () => {};
    const expires = !entry.indexing && !indexing.has(sendId) && (!entry.sendAction || !!entry.level);
    const expired = () => expires && deps.now() - entry.at >= OUTBOX_GIVE_UP_MS;
    try {
      if (entry.retireLine) {
        await settle(entry, "acked");
        settleSending(entry);
        return;
      }
      // A failure line with this attempt's start time can survive a kill before outbox release.
      const failed = entry.keep && !entry.level && deps.hasKeptFailure?.(entry);
      if (failed === null) {
        waitingForList.add(sendId);
        return;
      }
      waitingForList.delete(sendId);
      if (entry.givenUp || failed || expired()) {
        await finishFailed(entry, Object.assign(new Error(attemptTimedOutSentence()), { status: 408 }));
        return;
      }
      // Each attempt has its own clock: a POST or settings wait that never settles
      // is abandoned, counts as a failed attempt, and is retried with the same sendId.
      const remaining = expires ? Math.max(1, OUTBOX_GIVE_UP_MS - (deps.now() - entry.at)) : ATTEMPT_TIMEOUT_MS;
      const limit = Math.min(deps.attemptTimeoutMs ?? ATTEMPT_TIMEOUT_MS, remaining);
      const timedOut = new Promise<never>((_, reject) => {
        const fire = () => { controller.abort(); reject(Object.assign(new Error(attemptTimedOutSentence()), { status: 408 })); };
        if (deps.attemptTimer) cancelTimer = deps.attemptTimer(fire, limit);
        else { const handle = setTimeout(fire, limit); cancelTimer = () => clearTimeout(handle); }
      });
      timedOut.catch(() => {});
      const body = terminalSendReceipt(await Promise.race([entry.pressed && !first ? askAfter(entry, controller.signal) : postInOrder(entry, controller.signal, press), timedOut]));
      if (entry.sendAction && (body?.replacementSendId !== entry.sendAction.replacementSendId || typeof body?.replacementAttemptId !== "string" || !body?.receipt || body?.actionId !== entry.sendAction.actionId)) {
        throw Object.assign(new Error("Could not confirm the send action."), { status: 503 });
      }
      // A cut success response is not a receipt. Keep the draft and retry its original send ID.
      if (entry.draft && body?.ok !== true && body?.cancelled !== true && !body?.failure
        && !(body?.threadId === entry.threadId && (body.message?.id || (body.queued === true && body.queueId)))) {
        throw new Error(t("send.timedOut"));
      }
      if (entry.sendAction) await withOutbox(() => deps.outbox.remove(entry.sendAction!.sendId));
      if (superseded.has(sendId) && refusedByServer.has(sendId)) {
        // A refusal was observed for this id, so this late success must not consume the queued resend: the resend
        // starts when this attempt ends (the server re-admits a refused id; a durable row dedupes if it was accepted).
        return;
      }
      if (superseded.has(sendId)) {
        // The original was already settled when it was replaced; the server has this id, so the waiting resend is
        // acknowledged too (an ack is about s, the server's row, so it settles the newer attempt's record as well).
        const waiting = queued.get(sendId);
        const settled = deps.outbox.inRecord(entry) ? entry : waiting && deps.outbox.inRecord(waiting.entry) ? waiting.entry : undefined;
        if (settled) await settle(settled, receiptOutcome(body));
        deps.receipt(entry, body);
        queued.delete(sendId);
        if (waiting) { waiting.hooks.onReceipt?.(waiting.entry, body); waiting.resolve(); }
        return;
      }
      if (entry.keep && (refusedByServer.has(sendId) || ackedWhilePosting.has(sendId))) return;
      const settled = await settle(entry, receiptOutcome(body));
      settleSending(entry);
      if (settled) deps.receipt(settled, body);
      const hooks = hooksFor.get(sendId);
      hooksFor.delete(sendId);
      // After a reload no composer hook is stored: the record settle above is the cleanup.
      if (deps.outbox.allowed(entry)) hooks?.onReceipt?.(entry, body);
    } catch (error) {
      if (!deps.outbox.allowed(entry) && !isDefinitiveFailure(error)) return;
      // A Send again is its own action: a new press would be a second one, so this one goes on under its id, and the person is told now.
      const unconfirmedPress = isUnconfirmedSend(error) && Boolean(entry.sendAction || entry.resend);
      if (isForgetStampHeld(error)) {
        // H211 (b2) C3/D2: a Forget may have reached this send since its press (or the page cannot tell): nothing was posted, and it ends
        // as today's give-up ends, its words kept on this device; it leaves the outbox, so no timer, reconnect or reload sends it
        await finishFailed(entry, Object.assign(new Error(attemptTimedOutSentence()), { status: 408 }));
      } else if (ackedWhilePosting.has(sendId) || superseded.has(sendId)) {
        // Already settled when replaced; the queued resend (started below) is the one retry.
      } else if (refusedByServer.has(sendId)) {
        // The server refused this id while the POST was out: no automatic retry, the chip's Send again resends.
        inFlight.delete(sendId);
        resolveRefused(sendId);
        if (isDiskFullRefusal(error)) deps.recover(entry, error); // the chip has the words, and its box no longer listens: say why
      } else if (isIndexing(error)) {
        indexing.add(sendId);
        await withOutbox(() => deps.outbox.holdForIndex(entry));
        hooksFor.get(sendId)?.onIndexing?.(entry);
        retryLater(entry, error);
      } else if ((entry.pressed && entry.draft) || (isDefinitiveFailure(error) && !unconfirmedPress) || expired()) {
        // The waiting job's draft owns any further receipt checks and manual Send.
        await finishFailed(entry, error);
      } else {
        if (unconfirmedPress && !toldUnconfirmed.has(sendId)) { toldUnconfirmed.add(sendId); deps.recover(entry, error); }
        await withOutbox(() => deps.outbox.bump(entry));
        // Slow means network trouble only: no HTTP answer at all (fetch failure, abort) or our own attempt clock. A 503,
        // DATABASE_BUSY or any other server answer means the link works.
        const status = (error as { status?: unknown } | null)?.status;
        if (typeof status !== "number" || status === 408) { retryWaiting.add(sendId); notifySlow(); }
        retryLater({ ...entry, attempts: entry.attempts + 1 }, error);
      }
    } finally {
      cancelTimer();
      clearTimeout(slowTick);
      inFlight.delete(sendId);
      posting.delete(sendId);
      startedAt.delete(sendId);
      ackedWhilePosting.delete(sendId);
      superseded.delete(sendId);
      notifySlow();
      const next = queued.get(sendId);
      if (next) {
        queued.delete(sendId);
        void begin(next.entry, next.hooks).then(next.resolve);
      }
    }
  }

  function begin(entry: OutboxEntry, hooks: DeliveryHooks): Promise<void> {
    toldUnconfirmed.delete(entry.sendId);
    refusedByServer.delete(entry.sendId); // a fresh send (the chip's Send again) is a new attempt
    if (deps.outbox.inRecord(entry)) return start(entry, hooks, deps.outbox.add(entry));
    // H211 (b2) C2/C5: every press (a first send, the chip's Send again) stamps its own entry with the value held now, never an older one
    { const { forgetStamp: _old, ...unstamped } = entry; const stamp = deps.pressStamp?.(); entry = stamp ? { ...unstamped, forgetStamp: stamp } : unstamped; }
    const level = entry.kind === "bot" && deps.pendingLevel?.(entry.threadId);
    if (level) entry = { ...entry, level };
    const admitted = withOutbox(() => {
      const account = entry.keep && !entry.account ? deps.outbox.claimAccount() : undefined;
      if (account) entry = { ...entry, account };
      const result = deps.outbox.add(entry);
      if (result === "ok" && entry.keep) deps.retireLine?.(entry);
      return result;
    });
    return typeof admitted === "string" ? start(entry, hooks, admitted) : admitted.then(held => start(entry, hooks, held));
  }

  function start(entry: OutboxEntry, hooks: DeliveryHooks, held: ReturnType<Outbox["add"]>): Promise<void> {
    if (held === "gone") {
      // A drafted attempt that is no longer its record's send in flight: settled elsewhere before Sending showed.
      hooks.onGone?.(entry);
      return Promise.resolve();
    }
    if (held !== "ok") {
      // Not durable, so not sent and not shown as sent: the words stay with the person.
      const error = Object.assign(new Error(outboxFullSentence()), { status: 507, outbox: held });
      if (hooks.onFailed?.(entry, error) !== true && !entry.keep) deps.recover(entry, error);
      return Promise.resolve();
    }
    if (isHelpOrResend(entry)) for (const id of listedIds(entry)) pressed.set(id, { threadId: entry.threadId, owner: entry.account ?? "" });
    hooksFor.set(entry.sendId, hooks);
    const visible = entry.keep ? deps.outbox.list().find(item => item.sendId === entry.sendId) : entry;
    if (visible) showSending(visible);
    // The record is the state (A7): when another tab (or a delete) settles THIS attempt while this tab's POST is still
    // out or waiting to retry, its hooks and its Sending line settle here, keyed by (sendId, attemptId). If this tab
    // settled them first, or a newer attempt of the same id now owns the hooks, this does nothing.
    deps.outbox.watch(entry, (outcome) => {
      if (hooksFor.get(entry.sendId) !== hooks) return;
      hooksFor.delete(entry.sendId);
      settleSending(entry);
      if (!deps.outbox.allowed(entry)) return;
      if (outcome === "acked" || outcome === "cancelled") hooks.onReceipt?.(entry, { settledElsewhere: true, ...(outcome === "cancelled" ? { cancelled: true } : {}) });
      else hooks.onGone?.(entry);
    });
    return attempt(entry.sendId, !entry.draft?.automatic, true);
  }

  return {
    claimKept(account: string) {
      return withOutbox(async () => {
        claimPending = await deps.claimKeptLines?.(account, (failed, owner) => {
          deps.outbox.claimKept(entry => {
            const subject = owner(entry.at, entry.keep?.claimPermit);
            if (!subject) return entry;
            if (entry.retireLine) return deps.retireLine?.(entry) ? null : entry;
            // Finish a durable failure handoff before claiming either copy.
            if (failed(entry)) return null;
            if (claimPending) waitingForList.add(entry.sendId);
            return { ...entry, account: subject };
          });
        }) === false;
        for (const entry of sending.values()) {
          if (!entry.keep || entry.account) continue;
          const current = deps.outbox.currentKept(entry);
          if (current?.account) showSending(current);
          else settleSending(entry);
        }
      });
    },
    async retryKept(known?: KnownSends) {
      const account = deps.outbox.claimAccount();
      if (claimPending && account) await this.claimKept(account);
      if (!known || !waitingForList.size) return;
      const waiting = new Set(waitingForList);
      waitingForList.clear();
      this.reconcile(known, true, true, waiting);
    },
    pendingResend(threadId: string, sendId: string): OutboxEntry | undefined {
      return deps.outbox.list().find(e => e.threadId === threadId && e.sendAction?.sendId === sendId);
    },
    /** Who sent each Help or resend line on a thread, by every id the server lists it by ("" when unsigned): this tab's
     * presses first, then the outbox (a reload or another tab's press). */
    listedOwners(threadId: string): Record<string, string> {
      const owners: Record<string, string> = {};
      for (const e of deps.outbox.list()) if (e.threadId === threadId && isHelpOrResend(e)) for (const id of listedIds(e)) owners[id] = e.account ?? "";
      for (const [id, press] of pressed) if (press.threadId === threadId) owners[id] = press.owner;
      return owners;
    },
    /** Write the outbox entry, show the line, post. Call BEFORE the composer clears. */
    submit(entry: OutboxEntry, rawHooks: DeliveryHooks = {}): Promise<void> {
      const hooks = once(rawHooks);
      const sendId = entry.sendId;
      if (!inFlight.has(sendId)) return begin(entry, hooks);
      if (entry.keep) return Promise.resolve(); // two presses of the same retry still own one send
      // A POST for this id is still out (the chip's Send again during it). Never overwrite the live entry or its hooks:
      // settle the original now (its composer thaws), then run this one after the in-flight POST ends.
      // The captured attempt (a1), never the outbox's current occupant (a Send again's a2 is already in the record).
      const original = posting.get(sendId);
      const originalHooks = hooksFor.get(sendId);
      hooksFor.delete(sendId);
      superseded.add(sendId);
      if (original) {
        // fail(s, a1): a no-op on a record whose out is now a2; an undrafted entry is removed as before.
        void withOutbox(() => deps.outbox.settle(original, "failed"));
        settleSending(original);
        originalHooks?.onFailed?.(original, REFUSED());
      }
      const earlier = queued.get(sendId);
      if (earlier) earlier.hooks.onFailed?.(earlier.entry, REFUSED()); // double click: only the latest resend runs
      return new Promise<void>((resolve) => {
        queued.set(sendId, { entry, hooks, resolve });
        if (earlier) earlier.resolve();
      });
    },
    /** Invariant check: at most one outbox entry and one in-flight POST per send id; no live hooks without an entry. */
    audit(): string[] {
      const problems: string[] = [];
      const seen = new Set<string>();
      for (const e of deps.outbox.list()) {
        if (seen.has(e.sendId)) problems.push(`duplicate outbox entry ${e.sendId}`);
        seen.add(e.sendId);
      }
      for (const id of hooksFor.keys()) if (!seen.has(id)) problems.push(`hooks without an outbox entry ${id}`);
      for (const id of sending.keys()) if (!seen.has(id) && !inFlight.has(id)) problems.push(`Sending without an outbox entry ${id}`);
      for (const id of queued.keys()) if (!inFlight.has(id)) problems.push(`queued resend without an in-flight POST ${id}`);
      return problems;
    },
    /** After a (re)connect or reload: drop what the server already has a receipt for, deliver the rest. */
    reconcile(known: KnownSends, accountOnly = false, configKnown = true, only?: ReadonlySet<string>): void {
      for (const entry of deps.outbox.list()) {
        if (only && !only.has(entry.sendId)) continue;
        if (!entry.account && (entry.keep || isHelpOrResend(entry) ? !configKnown : accountOnly)) continue;
        if (entry.keep && known.refusedSendIds?.has(entry.sendId)) {
          resolveRefused(entry.sendId);
          continue;
        }
        const knownSend = known.messageSendIds.has(entry.sendId) || known.pendingSendIds.has(entry.sendId);
        if (entry.keep && knownSend) {
          acknowledgeKept(entry.sendId, { reconciled: true });
          continue;
        }
        if (inFlight.has(entry.sendId)) continue;
        if (!entry.sendAction && !entry.noSteer && knownSend) {
          // The server accepted while the acknowledgement was lost.
          const done = () => {
            settleSending(entry);
            const hooks = hooksFor.get(entry.sendId);
            hooksFor.delete(entry.sendId);
            hooks?.onReceipt?.(entry, { reconciled: true });
          };
          const retired = settle(entry, "acked");
          if (retired instanceof Promise) void retired.then(done);
          else done();
          continue;
        }
        if (!entry.givenUp && !entry.retireLine) showSending(entry);
        watchReconciled(entry);
        void attempt(entry.sendId, false);
      }
    },
    acknowledgeKept,
    forgetDeletedDrafts(owner: DeletedDraftOwner) {
      const purged = deps.outbox.forgetDeleted(owner);
      for (const entry of sending.values()) {
        if (!sendBelongsTo(entry, owner)) continue;
        outboxChanged(entry.sendId);
        hooksFor.delete(entry.sendId);
        settleSending(entry);
      }
      return purged;
    },
    purgeSignedOut(allowed: (account: string | undefined, at: number) => boolean): void {
      deps.outbox.purgeSignedOut();
      for (const entry of sending.values()) {
        if (!entry.keep || allowed(entry.account, entry.at)) continue;
        hooksFor.delete(entry.sendId);
        settleSending(entry);
      }
    },
    /** The server shows this id as a refused chip, or the person dismissed or re-sent it: see resolveRefused. */
    resolveRefused,
    forget: resolveRefused,
    inFlight: (sendId: string): boolean => inFlight.has(sendId),
    /** Derived from the current outbox: an attempt out past SLOW_AFTER_MS, or an entry waiting to retry. No sticky flag. */
    slow: (): boolean => {
      const now = deps.now();
      for (const t of startedAt.values()) if (now - t >= SLOW_AFTER_MS) return true;
      if (retryWaiting.size === 0) return false;
      const held = new Set(deps.outbox.list().map((e) => e.sendId));
      return [...retryWaiting].some((id) => held.has(id));
    },
  };
}

/** ML3: a terminal failed retry is definitive receipt information, not a transport failure. */
export function terminalSendReceipt(body: any): any {
  const state = body?.receipt?.state;
  return body?.existing === true && body?.ok === false && ["failed", "refused", "removed", "stopped", "unknown"].includes(state)
    ? { ...body, failure: state, ...(state === "removed" ? { cancelled: true } : {}) } : body;
}
export function isIndexing(error: unknown): boolean {
  const e = error as { status?: number; body?: { code?: string; accepted?: boolean } } | null;
  return e?.status === 503 && e.body?.code === "turn_index_not_ready" && e.body.accepted === false;
}
/** Shared by production delivery and mounted tests, including group actions. */
export function sendActionRequest(entry: OutboxEntry): { path: string; body: string } | undefined {
  if (!entry.sendAction) return undefined;
  return { path: `/api/${entry.kind === "group" ? "groups" : "bots"}/${encodeURIComponent(entry.kind === "group" ? entry.groupId! : entry.botId!)}/send-actions`, body: JSON.stringify(entry.sendAction) };
}

/** Stop/Remove targets survive close/reload; retries never adopt a newer receipt. */
export function persistedHelpAction(key: string, target: Omit<SendActionTarget, "actionId"> & { turnId?: string }): SendActionTarget | ScopedTurnStop {
  const storageKey = `murage.help.action:${key}`;
  const stored = localStorage.getItem(storageKey);
  if (stored) {
    const old = JSON.parse(stored);
    if (old.contract === 1 && typeof old.actionId === "string" && old.attemptId === target.attemptId && old.receiptRevision === target.receiptRevision && old.bindingEpoch === target.bindingEpoch && old.sendId === target.sendId && old.threadId === target.threadId && old.turnId === target.turnId) return old;
  }
  const action = { ...target, actionId: crypto.randomUUID() };
  localStorage.setItem(storageKey, JSON.stringify(action));
  return action;
}
