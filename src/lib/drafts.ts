// Unsent composer input, kept per conversation (U36, design
// U36-DRAFT-SEND-STATE-106). Each draft is ONE localStorage key,
// `murage-dr2:<subject>:<draftId>`, holding its words, attachments, mode, reply
// target, the send id that owns those words (`pin`) and the journal of the
// send in flight (`out`). Every state change is one setItem under one Web Lock
// on a fresh read, so a crash lands before or after a change, never inside it,
// and every tab sees the same state (a `storage` event carries it across).
// While `out` is set the draft is read-only in every tab and across reloads;
// the words never leave the box on a failure, so nothing is ever restored.
import { useCallback, useEffect, useMemo, useReducer, useState, useSyncExternalStore, type SetStateAction } from "react";
import { isAttachment, type Attachment } from "./composer-attachments.js";
import { newSendId } from "./send-id.js";
import { OWNER_SEND_QUEUE_MS } from "../../shared/send-notice.ts";

// Unsigned keys are for the generic notice only. A record always wins over them.
const KEY = "murage-drafts";
const ATTACHMENTS_KEY = "murage-draft-attachments";
export const OLD_OUTBOX_KEY = "murage-send-outbox";
export const OUTBOX_KEY = "murage-send-outbox-1026";
const FAILED_SENDS_KEY = "murage-draft-failed-sends";
const CLAIM_PERMIT_KEY = "murage-draft-claim-permit";
const DEFERRED_CLAIM_KEY = "murage-draft-deferred-claim";
const SIGNED_OUT_KEY = "murage-draft-signed-out-at";
/** One record per draft. */
export const DRAFT_RECORD_PREFIX = "murage-dr2:";
let subject: string | undefined;

// An answer that was begun on a question card, kept per question (its message id) in this tab's memory: a card that leaves the page
// and comes back shows the same words and choices. Never stored on the device, because an answer can be a secret.
const questionDrafts = new Map<string, { chat: string; value: unknown }>();
let questionsOf: string | undefined;
export const questionDraft = <T>(messageId: string): T | undefined => questionDrafts.get(messageId)?.value as T | undefined;
/** `chat` as a composer draft names it: `bot:<bot>:<thread>` or `group:<channel>:<thread>`. */
export function keepQuestionDraft(messageId: string, chat: string, value: unknown): void { questionDrafts.set(messageId, { chat, value }); }
export function dropQuestionDraft(messageId: string): void { questionDrafts.delete(messageId); }
export function forgetQuestionDrafts(owner: DeletedDraftOwner): void {
  for (const [id, { chat }] of questionDrafts) if (draftBelongsTo(chat, owner)) questionDrafts.delete(id);
}

export function setDraftSubject(owner?: string): void {
  subject = owner && !owner.includes(":") ? owner : undefined;
  if (!subject) return;
  if (questionsOf && questionsOf !== subject) questionDrafts.clear();
  questionsOf = subject;
}

// A captured key stays bound across a lock, an upload and a change of login.
export function draftKey(id: string, owner = subject): string {
  return /^(bot|group):/.test(id) ? (owner ? owner + ":" + id : "") : id;
}
const ownerOf = (id: string) => id.split(":", 1)[0]!;
const logicalId = (id: string) => id.slice(id.indexOf(":") + 1);
const mine = (id: string) => !!subject && ownerOf(id) === subject;

export function draftAllowed(account: string | undefined, at: number): boolean {
  const fences = readKeptObject(getStore(), SIGNED_OUT_KEY);
  return !!account && !!fences && (!(account in fences) || typeof fences[account] === "number")
    && at > signedOutAt(account, fences);
}
export function currentDraft(account: string | undefined, at: number): boolean {
  return account === subject && draftAllowed(account, at);
}

export function unsignedRow(value: unknown): boolean {
  return !!value && typeof value === "object" && ("draft" in value || "legacyDraft" in value || "displayCommand" in value);
}

const OLD_RECORD_PREFIX = "murage-draft:";
const OLDER_CLOSED_PREFIX = "murage-older-drafts-dismissed:";
const OLDER_CLOSED_EVENT = "murage-older-drafts-dismissed";

/** The old records that still hold words, files or a send in flight and were not closed: this chat's own, or any
 * chat's without one. Only looks. A storage that can't be read throws; a broken value holds nothing. */
function olderDraftIds(store: NonNullable<Store>, chat?: string): string[] {
  const json = (key: string) => {
    const raw = store.getItem(key);
    try { return JSON.parse(raw ?? "null"); } catch { return null; }
  };
  const filled = (value: unknown) => typeof value === "string" ? !!value.trim() : Array.isArray(value) && value.length > 0;
  const texts = json(KEY), files = json(ATTACHMENTS_KEY), rows = json(OLD_OUTBOX_KEY);
  const sends: string[] = (Array.isArray(rows) ? rows : []).filter(unsignedRow)
    .map(row => row.draft?.draftId ?? row.legacyDraft?.draftId ?? [row.kind, row.botId ?? row.groupId, row.threadId].join(":"));
  // The oldest records name the bot alone, without its thread.
  const ids = chat ? [chat, chat.split(":", 2).join(":")] : [
    ...storeKeys(store).filter(key => key.startsWith(OLD_RECORD_PREFIX)).map(key => key.slice(OLD_RECORD_PREFIX.length)),
    ...Object.keys(texts ?? {}), ...Object.keys(files ?? {}), ...sends,
  ];
  return ids.filter(id => {
    if (store.getItem(OLDER_CLOSED_PREFIX + id) !== null) return false;
    if (sends.includes(id)) return true;
    // A record wins over the older maps, as it did in 1.0.25.
    if (store.getItem(OLD_RECORD_PREFIX + id) === null) return filled(texts?.[id]) || filled(files?.[id]);
    const rec = json(OLD_RECORD_PREFIX + id);
    return filled(rec?.text) || filled(rec?.att) || filled(rec?.later) || !!rec?.out;
  });
}

function olderDrafts(chat?: string): "older" | "error" | null {
  try { return olderDraftIds(getStore()!, chat).length ? "older" : null; } catch { return "error"; }
}

/** The small x: hides the line for this chat for good. The old words stay where they are. */
export function dismissOlderDrafts(chat: string): void {
  const store = getStore();
  try { for (const id of olderDraftIds(store!, chat)) store!.setItem(OLDER_CLOSED_PREFIX + id, "1"); } catch { /* the line stays */ }
  (globalThis as { window?: EventTarget }).window?.dispatchEvent(new Event(OLDER_CLOSED_EVENT));
}

/** With a chat: its own old record. Without one (the update banner): any chat's. */
export function useOlderDrafts(chat?: string) {
  const [seen, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const target = (globalThis as { window?: EventTarget }).window;
    const events = ["storage", "pageshow", OLDER_CLOSED_EVENT];
    for (const event of events) target?.addEventListener(event, refresh);
    return () => { for (const event of events) target?.removeEventListener(event, refresh); };
  }, []);
  return useMemo(() => olderDrafts(chat), [chat, seen]);
}
const LOCK_NAME = "murage-drafts";
/** A lookup of a pinned send id gives up after this long; the press is refused, never guessed. */
export const DRAFT_LOOKUP_TIMEOUT_MS = 5_000;
/** A settle write the storage refused is tried again after this long (and on the next storage/online event). */
export const DRAFT_SETTLE_RETRY_MS = 30_000;
/** A conversation's failed list is for retrying by hand, not an archive. */
const MAX_FAILED_SENDS_PER_DRAFT = 20;

type ChannelMode = "chat" | "goal";
export interface KeptSendWords {
  draftId: string;
  text: string;
  channelMode?: ChannelMode;
  responderId?: string;
  lineAccount?: string;
  claimPermit?: string;
}

type KeptSendEntry = {
  keep?: KeptSendWords;
  account?: string;
  sendId: string;
  threadId: string;
  text: string;
  replyToId?: string;
  at: number;
};
export type DraftOutcome = "acked" | "refused" | "failed" | "cancelled";
/** An outbox entry (send-delivery.ts OutboxEntry) as the record keeps it: the draft is the record itself. Declared
 * here, structurally, so this module stays free of the store's path aliases (the server tests import it). */
export interface DraftOutboxEntry {
  /** This tab alone can confirm the pending reduction. Never publish its send until then. */
  level?: Promise<void>;
  questionHandle?: string;
  account?: string;
  sendId: string;
  kind: "bot" | "group";
  botId?: string;
  groupId?: string;
  threadId: string;
  text: string;
  replyToId?: string;
  /** VENUE-POST-1017: the Post in… pick (send-delivery.ts VenuePostPick), kept with the send so a retry or a reload carries it. */
  postTo?: { venueId: string; venueThreadId?: string };
  quoteMessageId?: string;
  /** What a waiting job's press connected (send-delivery.ts PressedStart), so a retry or a reload is held to it too. */
  pressed?: { way?: string; account?: string | null; flux?: string; own?: true };
  mode?: "chat" | "goal";
  responderId?: string;
  defaultResponder?: import("../../shared/group-responder.ts").GroupDefaultResponder;
  resend?: true;
  restoreGen?: string;
  stopGen?: string;
  actionId?: string;
  /** A 1.0.4 entry delivery took over undrafted (C1): the draft it came from and its snapshot's fingerprint. */
  legacyDraft?: LegacyDraftOwner;
  /** H211 (b2) C2 (send-delivery.ts OutboxEntry.forgetStamp): the Forget stamp held at the press, captured before any wait of the press. */
  forgetStamp?: string;
  at: number;
  attempts: number;
}
/** The draft a 1.0.4 outbox entry was sent from: kept on the entry when delivery strips its `draft`, so its ack or
 * refusal still clears those words (or the record that migrated them) and a later migration still takes its pin. */
export interface LegacyDraftOwner { draftId: string; fp: string; replyToId?: string }
/** What the send delivery lists for a record's send in flight. */
export interface DraftJournalEntry extends DraftOutboxEntry {
  draft?: { draftId: string; attemptId: string; text: string; requestText: string; attachments: Attachment[]; channelMode?: ChannelMode; replyToId?: string };
}
/** The content C of a draft. */
export interface DraftContent { text: string; questionHandle?: string; att: Attachment[]; mode: ChannelMode; reply?: string }
export interface CalendarApproval {
  withoutApp?: string;
  slug: "googlecalendar" | "outlook";
  alias: string;
  revision: string;
  stamp: string;
  until: number;
}
type WaitingPost = { at: number; fp: string; pressed: NonNullable<DraftOutboxEntry["pressed"]> };
export interface DraftRecord extends DraftContent {
  calendar?: CalendarApproval;
  calendarStarter?: true;
  at?: number;
  v: 3;
  /** Send cycle: +1 at every Send; an edit made against an older n is dropped. */
  n: number;
  /** The send id that owns exactly this content; fp "legacy" means the owner is unproven. */
  pin?: { s: string; fp: string; at: number; post?: WaitingPost };
  /** The send in flight. `entry` is the one copy of sendId, at and attempts. */
  out?: { a: string; fp: string; entry: DraftOutboxEntry };
  /** Attachments that arrived while `out` was set: they join the next draft. */
  later?: Attachment[];
  /** The last settle, for tabs holding hooks. */
  last?: { s: string; a?: string; o: DraftOutcome };
}

type Store = Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem" | "key" | "length">> | undefined;
type Values = Record<string, unknown>;

// ---------------------------------------------------------------- storage

// Reaching for localStorage is itself a failure point: on an origin with
// storage blocked the getter throws, and `typeof` doesn't shield it.
function getStore(): Store {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function read(store: Store, key: string): Values {
  try {
    const raw = store?.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Values) : {};
  } catch {
    return {};
  }
}

function storeKeys(store: Store): string[] {
  const keys: string[] = [];
  try {
    const length = typeof store?.length === "number" ? store.length : 0;
    for (let i = 0; i < length; i += 1) {
      const key = store?.key?.(i);
      if (typeof key === "string") keys.push(key);
    }
  } catch { /* unreadable storage lists nothing */ }
  return keys;
}

/** Every draft id that has a record. */
function recordIds(account = subject): string[] {
  if (!account) return [];
  return storeKeys(getStore()).filter((key) => key.startsWith(DRAFT_RECORD_PREFIX + account + ":")).map((key) => key.slice(DRAFT_RECORD_PREFIX.length));
}

// ---------------------------------------------------------------- the record

const EMPTY: DraftContent = { text: "", att: [], mode: "chat" };

function cyrb53(str: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** fp(C): the fingerprint that ties a send id to exactly this content. */
export function draftFingerprint(content: DraftContent): string {
  return cyrb53(JSON.stringify([content.text, content.att.map((item) => item.id).sort(), content.mode, content.reply ?? null, ...(content.questionHandle ? [content.questionHandle] : [])]));
}

const waitingFingerprint = (content: DraftContent) => draftFingerprint({ ...content, text: content.text.trim() });
const pinMatches = (pin: NonNullable<DraftRecord["pin"]>, content: DraftContent) =>
  pin.fp === draftFingerprint(content) || (pin.post !== undefined && pin.post.fp === waitingFingerprint(content));

const contentOf = (rec: DraftContent): DraftContent => ({ text: rec.text, questionHandle: rec.questionHandle, att: rec.att, mode: rec.mode, ...(rec.reply ? { reply: rec.reply } : {}) });
const emptyRecord = (): DraftRecord => ({ v: 3, n: 0, ...EMPTY });

function isEntryShape(value: unknown): value is DraftOutboxEntry {
  if (!value || typeof value !== "object") return false;
  const e = value as Record<string, unknown>;
  return typeof e.sendId === "string" && (e.kind === "bot" || e.kind === "group") && typeof e.threadId === "string"
    && typeof e.text === "string" && typeof e.at === "number" && typeof e.attempts === "number"
    && (e.forgetStamp === undefined || typeof e.forgetStamp === "string");
}

function parseRecord(raw: string | null): DraftRecord | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Record<string, any>;
    if (!value || typeof value !== "object" || value.v !== 3 || typeof value.n !== "number" || typeof value.text !== "string") return null;
    const rec: DraftRecord = {
      v: 3,
      n: value.n,
      at: value.at,
      text: value.text,
      ...(typeof value.questionHandle === "string" && value.questionHandle ? { questionHandle: value.questionHandle } : {}),
      att: Array.isArray(value.att) ? value.att.filter(isAttachment) : [],
      mode: value.mode === "goal" ? "goal" : "chat",
      ...(typeof value.reply === "string" ? { reply: value.reply } : {}),
    };
    if (value.calendarStarter === true) rec.calendarStarter = true;
    const wait = value.calendar;
    if (wait && (wait.slug === "googlecalendar" || wait.slug === "outlook")
      && (wait.withoutApp === undefined || typeof wait.withoutApp === "string")
      && typeof wait.alias === "string" && wait.alias.trim() && typeof wait.revision === "string"
      && typeof wait.stamp === "string" && wait.stamp && Number.isFinite(wait.until)) rec.calendar = wait;
    if (value.pin && typeof value.pin.s === "string" && typeof value.pin.fp === "string") {
      const post = value.pin.post;
      rec.pin = { s: value.pin.s, fp: value.pin.fp, at: Number(value.pin.at) || 0,
        ...(post && Number.isFinite(post.at) && typeof post.fp === "string" && post.pressed && typeof post.pressed === "object" ? { post } : {}) };
    }
    if (value.out && typeof value.out.a === "string" && typeof value.out.fp === "string" && isEntryShape(value.out.entry)) rec.out = { a: value.out.a, fp: value.out.fp, entry: value.out.entry };
    if (Array.isArray(value.later)) { const later = value.later.filter(isAttachment); if (later.length) rec.later = later; }
    if (value.last && typeof value.last.s === "string" && ["acked", "refused", "failed", "cancelled"].includes(value.last.o)) {
      rec.last = { s: value.last.s, o: value.last.o, ...(typeof value.last.a === "string" ? { a: value.last.a } : {}) };
    }
    if (!Array.isArray(value.att) || rec.att.length !== value.att.length || !["chat", "goal"].includes(value.mode)
      || (value.reply !== undefined && !rec.reply) || (value.pin !== undefined && !rec.pin)
      || (value.out !== undefined && !rec.out) || (value.later !== undefined && (!Array.isArray(value.later) || (rec.later?.length ?? 0) !== value.later.length))
      || (value.at !== undefined && !Number.isFinite(value.at))) return null;
    return rec;
  } catch {
    return null;
  }
}

/** Drafts this tab has seen a stored record for: a later removal of that key by another tab is a deletion (A2). */
const knownStored = new Set<string>();

// Only a successful miss is empty. A corrupt or inaccessible record stays occupied.
function readStoredRecord(id: string): DraftRecord | null {
  const account = ownerOf(id);
  if (!draftAllowed(account, Date.now()) || forgottenDrafts.has(id)) return null;
  try {
    const raw = getStore()!.getItem(DRAFT_RECORD_PREFIX + id);
    if (raw === null) { knownStored.delete(id); return emptyRecord(); }
    const rec = parseRecord(raw);
    if (!rec || !draftAllowed(account, rec.at ?? 0)) return null;
    const local = live.get(id)?.rec;
    if (!rec.out && local?.out?.entry.level && local.n === rec.n && rec.pin?.s === local.out.entry.sendId
      && rec.last?.a !== local.out.a && draftFingerprint(rec) === local.out.fp) rec.out = local.out;
    if (rec.out) {
      const e = rec.out.entry;
      if (e.account !== account || !draftAllowed(account, e.at) || !rec.out.a ||
        logicalId(id) !== [e.kind, e.kind === "bot" ? e.botId : e.groupId, e.threadId].join(":")) return null;
    }
    knownStored.add(id);
    return rec;
  } catch { return null; }
}

type ActiveEntry = DraftOutboxEntry & Pick<KeptSendEntry, "keep"> & { displayCommand?: unknown; noSteer?: boolean; sendAction?: unknown; resendNote?: unknown };
function readActiveOutbox(store: Store): ActiveEntry[] | null {
  try {
    const parsed: unknown = JSON.parse(store?.getItem(OUTBOX_KEY) ?? "[]");
    return Array.isArray(parsed) && parsed.every(isEntryShape) ? parsed : null;
  } catch { return null; }
}

const activeOutbox = (store: Store = getStore()) => readActiveOutbox(store) ?? [];

/** Called under the drafts lock. Removing the key is a fallback for a full store. */
export function writeUndraftedOutbox(store: Store, entries: readonly KeptSendEntry[]): boolean {
  if (!store) return false;
  const allowed = afterSignOut(store);
  const remaining = entries.filter(entry => !entry.keep || allowed(entry.account ?? "", entry.at));
  try {
    for (const entry of remaining) {
      if (entry.keep && !entry.account && !entry.keep.claimPermit) {
        const permit = unownedPermit(store);
        if (!permit) return false;
        entry.keep = { ...entry.keep, claimPermit: permit };
      }
    }
    store.setItem(OUTBOX_KEY, JSON.stringify(remaining));
    return true;
  } catch {
    if (remaining.length || !store.removeItem) return false;
    try { store.removeItem(OUTBOX_KEY); return true; } catch { return false; }
  }
}

function lockedRecord(id: string): DraftRecord | null {
  const known = knownStored.has(id);
  const rec = readStoredRecord(id);
  if (known && rec && rec.at === undefined && !knownStored.has(id)) {
    goneRemotely(id);
    return null;
  }
  return rec;
}

const forgottenDrafts = new Set<string>();
/** Drafts another tab deleted (their record key was removed under this tab, A2). Nothing is written for one again
 * unless the store still lists its conversation (`setDraftOwnerCheck`): a removal is never undone by a stale tab. */
const remoteGone = new Set<string>();
type OwnerCheck = (draftId: string) => boolean;
let ownerCheck: OwnerCheck | null = null;

/** The store supplies "is this draft's conversation still live". */
export function setDraftOwnerCheck(check: OwnerCheck | null): void { ownerCheck = check; }

/** True when nothing may be written for this draft: deleted here, or deleted in another tab and not re-validated. */
function blocked(id: string): boolean {
  if (forgottenDrafts.has(id)) return true;
  if (!remoteGone.has(id)) return false;
  let live = false;
  try { live = ownerCheck?.(logicalId(id)) === true; } catch { live = false; }
  if (live) remoteGone.delete(id);
  return !live;
}

function writeRecord(id: string, rec: DraftRecord): boolean {
  rec.at ??= Date.now();
  if (blocked(id) || !draftAllowed(ownerOf(id), rec.at)) return false;
  try {
    // Older tabs replay every stored out. Keep the words and pin durable, the attempt local.
    getStore()!.setItem(DRAFT_RECORD_PREFIX + id, JSON.stringify(rec.out?.entry.level ? { ...rec, out: undefined } : rec));
    knownStored.add(id);
    return true;
  } catch {
    return false;
  }
}

export async function foldOrphanAttachments(): Promise<void> {
  // Attachments left in `later` with no send out (a crash during a press, or a fold the storage refused) join the draft (C5).
  const orphans = recordIds().filter((id) => { const rec = readStoredRecord(id); return Boolean(rec && !rec.out && rec.later?.length); });
  await Promise.all(orphans.map((id) => foldLater(id)));
}

// ---------------------------------------------------------------- the lock

type LockManager = { request: <T>(name: string, callback: () => T | Promise<T>) => Promise<T> };
let fallbackChain: Promise<unknown> = Promise.resolve();
/** Without Web Locks a write is read back after this long before it counts (A1, section 4b). */
export const DRAFT_VERIFY_WINDOW_MS = 50;

const waitForDraftVerification = () => new Promise<void>(resolve => setTimeout(resolve, DRAFT_VERIFY_WINDOW_MS));

function webLocks(): LockManager | undefined {
  let locks: LockManager | undefined;
  try { locks = (globalThis.navigator as { locks?: LockManager } | undefined)?.locks; } catch { locks = undefined; }
  return locks && typeof locks.request === "function" ? locks : undefined;
}

/** One Web Lock serializes every read-modify-write of a record across tabs. It is the only thing the lock does.
 * Without one (an odd WebView) the fallback is a per-tab chain, and `confirmed` below closes the cross-tab race. */
export function withDraftLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const locks = webLocks();
  if (locks) return locks.request(LOCK_NAME, fn);
  const run = fallbackChain.then(fn, fn);
  fallbackChain = run.catch(() => undefined);
  return run;
}

/** Fail closed without Web Locks (A1): after a write, wait the verify window and read the record back; the write
 * counts only if it is still the stored value (another tab that read the same old record and wrote after us wins,
 * and this tab treats its own write as lost). With Web Locks, or with no storage at all, a write is final. */
async function confirmed(id: string, next: DraftRecord): Promise<boolean> {
  if (webLocks() || !getStore()) return true;
  await waitForDraftVerification();
  try { return getStore()!.getItem(DRAFT_RECORD_PREFIX + id) === JSON.stringify(next); } catch { return false; }
}

// ---------------------------------------------------------------- live state, per tab

interface Pending { calendarStarter?: true; questionHandle?: string; at: number; warn?: boolean; warningTimer?: ReturnType<typeof setTimeout>; text?: string; mode?: ChannelMode; reply?: { value: string | undefined }; adds: Map<string, Attachment>; removes: Set<string> }
export interface DraftView extends DraftContent { held: boolean; calendarStarter?: true }
interface Live { recording?: { clip: Blob; sending: boolean }; command?: string; ready: boolean; rec: DraftRecord; pending: Pending | null; view: DraftView }

const EMPTY_VIEW: DraftView = { ...EMPTY, held: false };
const live = new Map<string, Live>();
const listeners = new Map<string, Set<() => void>>();
const heldListeners = new Set<() => void>();

const samePath = (a: Attachment, b: Attachment) => a.kind !== "paste" && b.kind !== "paste" && a.kind === b.kind && a.path === b.path;

function applyOps(base: Attachment[], pending: Pending | null): Attachment[] {
  if (!pending || (!pending.adds.size && !pending.removes.size)) return base;
  const kept = base.filter((item) => !pending.removes.has(item.id));
  for (const item of pending.adds.values()) if (!kept.some((existing) => existing.id === item.id || samePath(existing, item))) kept.push(item);
  return kept;
}

/** This tab's presses between the click and W1 (or the refusal), per draft (A6): the draft is held for them too, so no
 * edit (text, attachments, reply, mode) lands after the click; edits queued before it still drain into W1. */
const pressing = new Set<string>();

function computeView(id: string, rec: DraftRecord, pending: Pending | null): DraftView {
  const reply = pending?.reply ? pending.reply.value : rec.reply;
  return {
    text: pending?.text ?? rec.text,
    calendarStarter: pending?.text === undefined ? rec.calendarStarter : pending.calendarStarter,
    questionHandle: pending?.text === undefined ? rec.questionHandle : pending.questionHandle,
    att: applyOps(rec.att, pending),
    mode: pending?.mode ?? rec.mode,
    ...(reply ? { reply } : {}),
    held: Boolean(rec.out) || pressing.has(id),
  };
}

function ensureLive(id: string): Live {
  let entry = live.get(id);
  if (!entry) {
    const stored = readStoredRecord(id);
    const rec = stored ?? emptyRecord();
    entry = { ready: !!stored, rec, pending: null, view: computeView(id, rec, null) };
    live.set(id, entry);
  }
  return entry;
}

function setPressing(id: string, on: boolean): void {
  if (on) pressing.add(id); else pressing.delete(id);
  const entry = live.get(id);
  if (entry) entry.view = computeView(id, entry.rec, entry.pending);
  notify(id);
}

function notify(id: string): void {
  for (const listener of [...(listeners.get(id) ?? [])]) listener();
  for (const listener of [...heldListeners]) listener();
}

function conflicts(entry: Live, rec: DraftRecord): boolean {
  return rec.n !== entry.rec.n || draftFingerprint(rec) !== draftFingerprint(entry.rec);
}

function adopt(id: string, rec: DraftRecord | null): void {
  const entry = live.get(id);
  if (entry) {
    entry.ready = !!rec;
    if (!entry.pending || (rec && !conflicts(entry, rec))) entry.rec = rec ?? emptyRecord();
    entry.view = computeView(id, entry.rec, entry.pending);
  }
  settleWatches(id, rec);
  notify(id);
}

function changed(id: string): void {
  adopt(id, readStoredRecord(id));
}

// Audio stays only in this tab's live draft, which sign-out and conversation deletion evict.
export function useDraftRecording(id: string) {
  const entry = id && mine(id) ? ensureLive(id) : undefined;
  const recording = useSyncExternalStore(subscribeDraftHeld, () => entry?.recording, () => undefined);
  const setRecording = useCallback((next?: Live["recording"]) => {
    if (!entry || live.get(id) !== entry || !mine(id)) return;
    entry.recording = next;
    notify(id);
  }, [entry, id]);
  return [recording, setRecording] as const;
}

export function useDraftStatus(id: string) {
  return useSyncExternalStore(subscribeDraftHeld, () => {
    const entry = ensureLive(id);
    return entry.pending ? entry.pending.warn ? "dirty" : "saving" : entry.ready && mine(id) ? "ready" : "waiting";
  });
}

export function subscribeDraft(id: string, listener: () => void): () => void {
  id = draftKey(id);
  const set = listeners.get(id) ?? new Set<() => void>();
  set.add(listener);
  listeners.set(id, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(id);
  };
}

/** The draft as this tab shows it: the stored record plus this tab's unsaved edits. */
export function readComposerDraft(id: string): DraftView {
  id = draftKey(id);
  return mine(id) ? ensureLive(id).view : EMPTY_VIEW;
}

/** Receipt lookup owns the send ID. The card only owns the content the person pressed. */
export function waitingDraftPost(id: string) {
  if (!mine(id)) return;
  const { rec, view } = ensureLive(id);
  if (!rec.out && rec.pin?.post && rec.last?.s === rec.pin.s && rec.last.o === "failed") {
    return { sendId: rec.pin.s, pressed: rec.pin.post.pressed, matches: pinMatches(rec.pin, view) };
  }
}

/** Only this account's unchanged, unsent calendar request can resume after a restart. */
export function calendarApproval(id: string): CalendarApproval | undefined {
  if (!id || !mine(id)) return;
  const entry = ensureLive(id);
  if (!entry.pending && !entry.view.held) return entry.rec.calendar;
}

export function changeCalendarApproval(id: string, text: string, expected?: CalendarApproval, next?: CalendarApproval): Promise<boolean> {
  return withDraftLock(() => {
    if (!mine(id) || isDraftHeld(id)) return false;
    const entry = ensureLive(id);
    const rec = lockedRecord(id);
    if (!rec || entry.pending || rec.out || rec.text !== text || conflicts(entry, rec)
      || JSON.stringify(rec.calendar) !== JSON.stringify(expected)) return false;
    if (next) rec.calendar = next; else delete rec.calendar;
    if (!writeRecord(id, rec)) return false;
    adopt(id, rec);
    return true;
  });
}

/** Held: a send of this draft is out (in this tab, another tab, or before a reload). Read-only until it settles. */
export function isDraftHeld(id: string): boolean {
  id = draftKey(id);
  return !mine(id) || !ensureLive(id).ready || ensureLive(id).view.held;
}

/** For useSyncExternalStore: every composer re-reads its held flag on any record change. */
export function subscribeDraftHeld(listener: () => void): () => void {
  heldListeners.add(listener);
  return () => { heldListeners.delete(listener); };
}

// ---------------------------------------------------------------- edits and persist

const persistQueued = new Set<string>();
const DRAFT_SAVE_WARNING_MS = 2_000;

function warnUnsaved(id: string, pending: Pending): void {
  if (live.get(id)?.pending !== pending || pending.warn) return;
  pending.warn = true;
  notify(id);
}

function startSaveWarning(id: string, pending: Pending): void {
  clearTimeout(pending.warningTimer);
  pending.warn = false;
  pending.warningTimer = setTimeout(() => warnUnsaved(id, pending), DRAFT_SAVE_WARNING_MS);
}

function schedulePersist(id: string): void {
  if (persistQueued.has(id)) return;
  persistQueued.add(id);
  queueMicrotask(() => {
    persistQueued.delete(id);
    void persistDraft(id).catch(() => undefined);
  });
}

function edit(id: string, change: (pending: Pending, view: DraftView) => void): boolean {
  id = draftKey(id);
  if (blocked(id)) return false;
  const entry = ensureLive(id);
  if (!mine(id) || !entry.ready || !draftAllowed(ownerOf(id), Date.now()) || entry.rec.out || pressing.has(id)) return false;
  const pending = entry.pending ?? { at: Date.now(), adds: new Map(), removes: new Set() };
  change(pending, entry.view);
  if (!entry.pending) startSaveWarning(id, pending);
  entry.command = undefined;
  entry.pending = pending;
  entry.view = computeView(id, entry.rec, pending);
  notify(id);
  schedulePersist(id);
  return true;
}

/** A remounted composer can edit again before the previous command answers. */
export function beginCommandDraft(id: string, sendId: string, text: string) {
  const entry = ensureLive(id);
  entry.command = sendId;
  return () => {
    if (entry.command !== sendId || live.get(id) !== entry || entry.view.text !== text) return false;
    const rec = lockedRecord(id);
    return !!rec && !conflicts(entry, rec) && setComposerDraftText(id, "");
  };
}

export function setComposerDraftText(id: string, text: string, calendarStarter = false, questionHandle?: string): boolean {
  return edit(id, (pending) => { pending.text = text; pending.questionHandle = questionHandle; pending.calendarStarter = calendarStarter || undefined; });
}

export function setComposerDraftMode(id: string, mode: ChannelMode): boolean {
  return edit(id, (pending) => { pending.mode = mode; });
}

export function setComposerDraftReply(id: string, messageId: string | undefined): boolean {
  return edit(id, (pending) => { pending.reply = { value: messageId }; });
}

export function setComposerDraftAttachments(id: string, next: SetStateAction<Attachment[]>): boolean {
  return edit(id, (pending, view) => {
    const previous = view.att;
    const value = typeof next === "function" ? next(previous) : next;
    for (const item of previous) {
      if (value.some((kept) => kept.id === item.id)) continue;
      pending.adds.delete(item.id);
      pending.removes.add(item.id);
    }
    for (const item of value) {
      if (previous.some((existing) => existing.id === item.id)) continue;
      pending.removes.delete(item.id);
      pending.adds.set(item.id, item);
    }
  });
}

/** The pending edits of a live draft folded into a fresh record (attachments as operations, the rest last-writer-wins). */
function drained(entry: Live, rec: DraftRecord): DraftRecord {
  const pending = entry.pending;
  if (!pending) return rec;
  const reply = pending.reply ? pending.reply.value : rec.reply;
  const next: DraftRecord = { ...rec, at: pending.at, text: pending.text ?? rec.text, mode: pending.mode ?? rec.mode, att: applyOps(rec.att, pending) };
  delete next.calendar;
  if (pending.text !== undefined) {
    next.questionHandle = pending.questionHandle;
    if (pending.calendarStarter) next.calendarStarter = true; else delete next.calendarStarter;
  }
  if (reply) next.reply = reply; else delete next.reply;
  return next;
}

/** persist(D): write this tab's edits under the lock, only if no send is out and n is the one they were made against. */
export async function persistDraft(id: string): Promise<boolean> {
  id = draftKey(id);
  let pending = live.get(id)?.pending;
  let saved = false;
  try {
    saved = await withDraftLock(async () => {
      const entry = live.get(id);
      pending = entry?.pending;
      if (!entry || blocked(id)) return false;
      const rec = lockedRecord(id);
      if (!pending) return !!rec && !rec.out && !pressing.has(id) && !conflicts(entry, rec);
      // Attachments are operations on the fresh list. A press still checks the entire visible draft.
      if (!rec || rec.out || rec.n !== entry.rec.n || rec.text !== entry.rec.text
        || rec.reply !== entry.rec.reply || rec.mode !== entry.rec.mode) return false;
      const next = drained(entry, rec);
      if (!writeRecord(id, next)) return false;
      if (!webLocks() && !await confirmed(id, next)) return false;
      if (entry.pending === pending && draftFingerprint(drained(entry, next)) === draftFingerprint(next)) {
        clearTimeout(pending.warningTimer);
        entry.pending = null;
      } else {
        entry.rec = next; // Edits made during verification build on this tab's confirmed write.
        if (entry.pending === pending) startSaveWarning(id, pending);
      }
      adopt(id, next);
      return true;
    });
    return saved;
  } finally {
    if (!saved && pending) warnUnsaved(id, pending);
  }
}

export function hasPendingDrafts(): boolean {
  return [...live.values()].some(entry => entry.pending);
}

export async function persistPendingDrafts(): Promise<void> {
  await Promise.all([...live].map(([id, entry]) => entry.pending && persistDraft(id)));
}

/** Fill a draft only if it is empty (a starter profile's first task, A3): `decide` sees the content read INSIDE the lock
 * (this tab's unsaved edits included) and returns what to put in, or null to keep what is there. The check and the
 * insert are one locked section, so a newer edit that already landed is never overwritten. True when the draft now
 * holds the restored content or kept its own; false when a send is out or storage refused the write. */
export function restoreComposerDraftIfEmpty(
  id: string,
  decide: (current: DraftContent) => { text: string; attachments: Attachment[]; channelMode?: ChannelMode } | null,
  acknowledgedSend?: string,
): Promise<boolean> {
  id = draftKey(id);
  const at = Date.now();
  return withDraftLock(() => {
    if (blocked(id) || !draftAllowed(ownerOf(id), at)) return false;
    const rec = lockedRecord(id);
    if (!rec || rec.out || pressing.has(id)) return false;
    if (acknowledgedSend && (rec.last?.o !== "acked" || rec.last.s !== acknowledgedSend)) return false;
    const entry = live.get(id);
    if (entry?.pending || rec.reply || rec.mode === "goal" || rec.text || rec.att.length || rec.later?.length) return true;
    const current = contentOf(rec);
    const draft = decide(current);
    if (!draft) return true;
    const next: DraftRecord = { ...rec, at, text: draft.text, att: draft.attachments, mode: draft.channelMode ?? "chat" };
    if (acknowledgedSend) delete next.last;
    if (!writeRecord(id, next)) return false;
    if (entry) entry.pending = null;
    adopt(id, next);
    return true;
  });
}

/** Add attachment chips to a draft from outside its composer ("Use as reference", an upload finishing after navigation).
 * The target is picked from the record read inside the lock: `later` while a send is out, otherwise the draft itself.
 * Resolves true only once that write landed; the same file is not added twice.
 * `keepInTab` (the composer's own uploads): when storage refuses the write and no send is out, the chips join this
 * tab's draft like typed words do (section 3 `live`, F11 "runs in memory"): they show in the box, stay with this
 * draft across navigation in this tab, and are written by the next persist that lands. True then means "in the
 * draft". Without it (image reference) true always means "stored" (A4, F27). */
export function appendComposerDraftAttachments(id: string, added: Attachment[], options: { keepInTab?: boolean; at?: number } = {}): Promise<boolean> {
  id = draftKey(id);
  const at = options.at ?? Date.now();
  if (added.length === 0) return Promise.resolve(true);
  return withDraftLock(() => {
    if (blocked(id) || !draftAllowed(ownerOf(id), at)) return false;
    const keepHere = (items: Attachment[], fresh: DraftRecord | null): boolean => {
      if (!options.keepInTab || blocked(id)) return false;
      // Edits are made against the record read inside the lock: a send cycle another tab finished first is taken
      // (dropping this tab's older edits, as persist would), so the kept chip is never discarded by the n guard.
      const entry = live.get(id);
      if (fresh && entry && entry.rec.n !== fresh.n) adopt(id, fresh);
      return edit(id, (pending, view) => {
        const shown = [...view.att];
        for (const item of items) {
          if (shown.some((existing) => existing.id === item.id || samePath(existing, item))) continue;
          shown.push(item);
          pending.removes.delete(item.id);
          pending.adds.set(item.id, item);
        }
      });
    };
    const rec = lockedRecord(id);
    if (!rec) return false;
    // While a send is out, or this tab's press is between the click and W1 (A6), they wait in `later`.
    const toLater = Boolean(rec.out) || pressing.has(id);
    const target = toLater ? (rec.later ?? []) : rec.att;
    // Deduplicated against the durable destination only (A4): an attachment being sent, or one only in this tab's
    // unsaved edits, is still written, so true always means "stored".
    const fresh = added.filter((item) => !target.some((existing) => existing.id === item.id || samePath(existing, item)));
    if (!fresh.length) return true;
    const next: DraftRecord = toLater ? { ...rec, later: [...target, ...fresh] } : { ...rec, att: [...rec.att, ...fresh] };
    // A refused `later` write is never kept in the tab: a held draft takes no edits (F27).
    next.at = at;
    if (!writeRecord(id, next)) return toLater ? false : keepHere(fresh, rec);
    const entry = live.get(id);
    if (!toLater && entry?.pending) for (const item of fresh) entry.pending.removes.delete(item.id);
    adopt(id, next);
    return true;
  });
}

// ---------------------------------------------------------------- send (section 4)

export type DraftSendLookupResult = "ack" | "refused" | "cancelled" | "pending" | "none";
type Lookup = (threadId: string, sendId: string, signal: AbortSignal, waiting: boolean) => Promise<DraftSendLookupResult>;
let lookupImpl: Lookup | null = null;

/** The store supplies GET /api/sends/:threadId/:sendId. */
export function setDraftSendLookup(lookup: Lookup | null): void { lookupImpl = lookup; }

function threadOfDraft(id: string, rec?: DraftRecord): string | undefined {
  if (rec?.out?.entry.threadId) return rec.out.entry.threadId;
  const parts = logicalId(id).split(":");
  return (parts[0] === "bot" || parts[0] === "group") && parts.length >= 3 ? parts.slice(2).join(":") : undefined;
}

/** One lookup, never inside the lock, with a 5 s deadline. "error" keeps everything as it is. */
async function lookupSend(threadId: string | undefined, sendId: string, waiting: boolean): Promise<DraftSendLookupResult | "error"> {
  if (!threadId) return "none";
  if (!lookupImpl) return "error";
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookupImpl(threadId, sendId, controller.signal, waiting),
      new Promise<"error">((resolve) => { timer = setTimeout(() => { controller.abort(); resolve("error"); }, DRAFT_LOOKUP_TIMEOUT_MS); }),
    ]);
  } catch {
    return "error";
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const outcomeOf = (result: DraftSendLookupResult): DraftOutcome | null =>
  result === "ack" ? "acked" : result === "refused" ? "refused" : result === "cancelled" ? "cancelled" : null;

const unresolvedPost = (result: DraftSendLookupResult, post: WaitingPost | undefined, at: number) =>
  result === "pending" || (result === "none" && !!post?.at && at - post.at < OWNER_SEND_QUEUE_MS);

/** The transitions of section 4 on one record. Null: nothing in this record is about that send. */
function transition(rec: DraftRecord, s: string, a: string | undefined, o: DraftOutcome): DraftRecord | null {
  if (a && rec.out?.a !== a) return null;
  const outIs = rec.out?.entry.sendId === s;
  const pinIs = !rec.out && rec.pin?.s === s;
  if (o === "failed") {
    if (!rec.out || !outIs || rec.out.a !== a) return null;
    const next: DraftRecord = { ...rec, att: [...rec.att, ...(rec.later ?? []).filter((item) => !rec.att.some((x) => x.id === item.id))], last: { s, a, o } };
    // Records written before POST times were stored can still recover their original press.
    if (rec.pin && !rec.pin.post && rec.out.entry.pressed) {
      next.pin = { ...rec.pin, post: { at: rec.out.entry.at, fp: waitingFingerprint(rec), pressed: rec.out.entry.pressed } };
    }
    delete next.out;
    delete next.later;
    return next;
  }
  if (!outIs && !pinIs) return null;
  const owner = rec.out ?? rec.pin!;
  const clear = o !== "cancelled" && (draftFingerprint(rec) === owner.fp || (rec.pin?.s === s && rec.pin.post?.fp === waitingFingerprint(rec)));
  const base = clear ? { ...EMPTY } : contentOf(rec);
  const later = (rec.later ?? []).filter((item) => !base.att.some((x) => x.id === item.id));
  const next: DraftRecord = { v: 3, n: rec.n, at: rec.at, ...base, att: [...base.att, ...later], last: { s, ...(rec.out ? { a: rec.out.a } : {}), o } };
  return next;
}

/** A late receipt must see edits already displayed here, even before the debounce writes them. */
async function writeTransition(id: string, rec: DraftRecord, s: string, a: string | undefined, o: DraftOutcome): Promise<DraftRecord | null | false> {
  const entry = rec.pin?.post && !rec.out ? live.get(id) : undefined;
  const edited = entry?.pending && !conflicts(entry, rec) ? entry : undefined;
  const content = edited ? drained(edited, rec) : rec;
  const next = transition(content, s, a, o);
  if (!next) return null;
  if (!writeRecord(id, next)) return false;
  if (edited) {
    if (!webLocks() && !await confirmed(id, next)) return false;
    if (draftFingerprint(drained(edited, rec)) === draftFingerprint(content)) {
      clearTimeout(edited.pending?.warningTimer);
      edited.pending = null;
    } else edited.rec = next;
  }
  return next;
}

/** A settle write the storage refused: H stays, and the same transition is tried again later. */
const unsettled = new Map<string, { id?: string; s: string; a?: string; o: DraftOutcome }>();
let retryTimer: ReturnType<typeof setTimeout> | null = null;

function armRetry(): void {
  if (!retryTimer) retryTimer = setTimeout(retryUnsettled, DRAFT_SETTLE_RETRY_MS);
}

/** Anything waiting on a refused write: settles and folds (C5). */
const retryPending = (): boolean => unsettled.size > 0 || foldRetry.size > 0;

function retryUnsettled(): void {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  const all = [...unsettled.values()];
  unsettled.clear();
  for (const item of all) void settleDraftSend(item.id, item.s, item.a, item.o);
  for (const id of [...foldRetry]) void foldLater(id);
}

/** Settle a send on its record (or, without an id, on whichever record holds it): ack, refused or cancelled by s,
 * failed by (s, a). A duplicate, late or other-tab outcome applies once or finds nothing. True when a record changed. */
export function settleDraftSend(id: string | undefined, s: string, a: string | undefined, o: DraftOutcome): Promise<boolean> {
  const account = subject;
  if (id) id = draftKey(id);
  return withDraftLock(async () => {
    let any = false;
    for (const draftId of id ? [id] : account ? recordIds(account) : []) {
      if (blocked(draftId)) continue;
      // Without Web Locks a settle another tab overwrote is applied again to what it wrote (A1), a few times at most.
      for (let round = 0; round < 3; round += 1) {
        const rec = lockedRecord(draftId);
        const next = rec && await writeTransition(draftId, rec, s, a, o);
        if (next === null) break;
        if (next === false) {
          // A local attempt is already absent on disk. A full device must not keep its box locked.
          if (rec?.out?.entry.level && o === "failed") adopt(draftId, transition(rec, s, a, o));
          unsettled.set(`${draftId}\u0000${s}\u0000${a ?? ""}\u0000${o}`, { id: draftId, s, a, o });
          armRetry();
          break;
        }
        any = true;
        adopt(draftId, next);
        if (o === "failed") queueMicrotask(() => { void checkDraftPin(draftId, s); });
        if (!(await confirmed(draftId, next))) { adopt(draftId, readStoredRecord(draftId)); continue; }
        break;
      }
    }
    return any;
  });
}

/** Look a pinned (or in-flight) send id up on the server and apply what it says, if the record still holds that send at the same n. */
export async function checkDraftPin(id: string, s: string): Promise<DraftSendLookupResult | "error" | "dropped"> {
  id = draftKey(id);
  // Ordinary edited pins are left for Send (B2). Waiting jobs keep asking even while the owner edits.
  if (!mine(id)) return "dropped";
  const stalePin = (rec: DraftRecord) => !rec.out && rec.pin?.s === s && !rec.pin.post && !pinMatches(rec.pin, rec);
  const captured = await withDraftLock(() => {
    const rec = lockedRecord(id);
    if (!rec || stalePin(rec)) return null;
    const holds = rec.out?.entry.sendId === s || (!rec.out && rec.pin?.s === s);
    return holds ? { n: rec.n, threadId: threadOfDraft(id, rec), post: rec.pin?.post } : null;
  });
  // The record no longer holds that send (or its pin is stale): a lookup that failed earlier is not tried again (D5).
  if (!captured) { lookupRetry.delete(`${id}\u0000${s}`); return "dropped"; }
  if (!mine(id)) return "dropped";
  const at = Date.now();
  const result = await lookupSend(captured.threadId, s, !!captured.post);
  if (result === "error") { lookupRetry.add(`${id}\u0000${s}`); return result; }
  lookupRetry.delete(`${id}\u0000${s}`);
  const outcome = outcomeOf(result);
  if (!outcome) return unresolvedPost(result, captured.post, at) ? "pending" : result;
  const applied = await withDraftLock(async () => {
    const rec = lockedRecord(id);
    // The result is about the record as it was captured: a new n, or a pin made stale during the GET, drops it.
    if (!rec || rec.n !== captured.n || stalePin(rec)) return false;
    const next = await writeTransition(id, rec, s, rec.out?.a, outcome);
    if (!next) return false;
    adopt(id, next);
    return true;
  });
  return applied ? result : "dropped";
}

/** Lookups that failed (offline, timed out): tried again on the next `online` or load, with the P records. */
const lookupRetry = new Set<string>();

/** The load check (and `online`): every P record (a failed send whose words are still in the box) is looked up once,
 * and every lookup that failed earlier is tried again. */
export async function checkPinnedDrafts(): Promise<void> {
  const checks = new Map<string, [string, string]>();
  for (const id of recordIds()) {
    const rec = readStoredRecord(id);
    if (rec && !rec.out && rec.pin && (rec.pin.post || pinMatches(rec.pin, rec))) checks.set(`${id}\u0000${rec.pin.s}`, [id, rec.pin.s]);
  }
  for (const key of lookupRetry) { const [id, s] = key.split("\u0000") as [string, string]; checks.set(key, [id, s]); }
  await Promise.all([...checks.values()].map(([id, s]) => checkDraftPin(id, s)));
}

export type BeginDraftSendResult =
  | { ok: true; sendId: string; attemptId: string; content: DraftContent }
  | { ok: false; reason: "held" | "changed" | "notSaved" | "earlierArrived" | "checkFailed" | "gone" };

type ShownDraft = Pick<DraftContent, "text" | "att" | "mode" | "questionHandle"> & { reply?: string | null };

const newAttemptId = (): string => newSendId();

/** Send: W1 writes the content, n+1, the pin and the journal in ONE setItem before any POST. A stale pin (the person
 * edited after a failure, or an unproven 1.0.4 pin) is looked up first, outside the lock. `expect` is what the composer
 * showed; the press is refused if the drained draft is not that (nothing is sent that was not shown). Its `reply` is the
 * quoted message shown, null for none; a box that shows no quote leaves it out. */
export async function beginDraftSend(
  id: string,
  expect: ShownDraft,
  build: (sendId: string, content: DraftContent) => DraftOutboxEntry,
  forgetStamp?: string,
): Promise<BeginDraftSendResult> {
  id = draftKey(id);
  const at = Date.now();
  if (!mine(id) || pressing.has(id)) return Promise.resolve({ ok: false, reason: "held" });
  // The press reservation (A6): from here to W1 or the refusal, no edit lands; the edits queued before it drain into W1.
  setPressing(id, true);
  let begun: BeginDraftSendResult | undefined;
  try {
    begun = await pressOnce(id, at, expect, build, forgetStamp);
    return begun;
  } finally {
    setPressing(id, false);
    // Attachments that arrived during a press that did not send wait in `later` with no send out: they join the draft.
    if (!begun?.ok) void foldLater(id);
  }
}

/** Folds a refused write tried again (C5), with the settle retries: the 30 s timer, the next storage or online event. */
const foldRetry = new Set<string>();

function foldLater(id: string): Promise<void> {
  return withDraftLock(() => {
    foldRetry.delete(id);
    if (blocked(id) || pressing.has(id)) return; // a press of this tab still owns its `later`; it folds when the press ends
    const rec = readStoredRecord(id);
    if (!rec || rec.out || !rec.later?.length) return;
    const next: DraftRecord = { ...rec, att: [...rec.att, ...rec.later.filter((item) => !rec.att.some((x) => x.id === item.id))] };
    delete next.later;
    if (writeRecord(id, next)) adopt(id, next);
    else { foldRetry.add(id); armRetry(); }
  });
}

async function pressOnce(
  id: string,
  at: number,
  expect: ShownDraft,
  build: (sendId: string, content: DraftContent) => DraftOutboxEntry,
  forgetStamp: string | undefined,
): Promise<BeginDraftSendResult> {
  const post = waitingDraftPost(id);
  const earlierSend = post && !post.matches ? post.sendId : undefined;
  for (let round = 0; round < 3; round += 1) {
    const step = await withDraftLock(async (): Promise<BeginDraftSendResult | { lookup: string; n: number; threadId?: string; waiting: boolean }> => {
      if (blocked(id) || !draftAllowed(ownerOf(id), at)) return { ok: false, reason: "gone" };
      const entry = ensureLive(id);
      const rec = lockedRecord(id);
      if (!rec) return { ok: false, reason: blocked(id) ? "gone" : "notSaved" };
      // Another receipt reader may acknowledge the old send before this press gets the lock back.
      if (earlierSend && rec.last?.s === earlierSend && rec.last.o === "acked") return { ok: false, reason: "earlierArrived" };
      if (rec.out || conflicts(entry, rec)) {
        adopt(id, rec);
        return { ok: false, reason: rec.out ? "held" : "changed" };
      }
      const content = contentOf(drained(entry, rec));
      if (content.text !== expect.text || content.mode !== expect.mode || draftFingerprint({ ...content, reply: undefined }) !== draftFingerprint({ text: expect.text, att: expect.att, mode: expect.mode, questionHandle: expect.questionHandle })) {
        return { ok: false, reason: "changed" };
      }
      const fp = draftFingerprint(content);
      if (expect.reply !== undefined && (content.reply ?? null) !== expect.reply) return { ok: false, reason: "changed" };
      const reuse = rec.pin && pinMatches(rec.pin, content) ? rec.pin : null;
      if (rec.pin && !reuse) return { lookup: rec.pin.s, n: rec.n, threadId: threadOfDraft(id, rec), waiting: !!rec.pin.post };
      const sendId = reuse?.s ?? newSendId();
      const attemptId = newAttemptId();
      const next: DraftRecord = {
        v: 3,
        n: rec.n + 1, at,
        ...content,
        pin: { s: sendId, fp, at: reuse?.at ?? Date.now(), ...(reuse?.post ? { post: reuse.post } : {}) },
        // H211 (b2) C2: the value the caller captured at the press, before the lock and lookup waits here (never read again now)
        out: { a: attemptId, fp, entry: { ...build(sendId, content), ...(forgetStamp ? { forgetStamp } : {}), account: ownerOf(id), at } },
        ...(rec.later?.length ? { later: rec.later } : {}),
        ...(rec.last ? { last: rec.last } : {}),
      };
      if (!writeRecord(id, next)) return { ok: false, reason: "notSaved" }; // nothing posted; the words stay where they are
      entry.pending = null;
      if (next.out?.entry.level) entry.rec = next;
      if (!webLocks() && getStore()) {
        // No Web Locks (A1, C3): after the verify window the press is ours only if the stored record still holds THIS
        // attempt (s, a). Another tab's append to `later` keeps it, and the fresh record (with that attachment) is adopted.
        // Another tab's W1 (or a stale write without `out`) means this press is lost, quietly: nothing posts from here,
        // and whatever H is stored belongs to the tab that wrote it.
        await waitForDraftVerification();
        const stored = readStoredRecord(id);
        adopt(id, stored);
        if (!stored?.out || stored.out.entry.sendId !== sendId || stored.out.a !== attemptId) return { ok: false, reason: stored?.out ? "held" : "changed" };
        return { ok: true, sendId, attemptId, content };
      }
      adopt(id, next);
      return { ok: true, sendId, attemptId, content };
    });
    if (!("lookup" in step)) return step;
    if (!mine(id)) return { ok: false, reason: "changed" };
    const result = await lookupSend(step.threadId, step.lookup, step.waiting);
    if (result === "error") return { ok: false, reason: "checkFailed" };
    const arrived = await withDraftLock(async () => {
      const rec = lockedRecord(id);
      if (!rec) return "unsaved" as const;
      if (rec.n !== step.n || rec.out || rec.pin?.s !== step.lookup) return "moved" as const;
      if (unresolvedPost(result, rec.pin.post, at)) return "pending" as const;
      const outcome = outcomeOf(result);
      // Not arrived: the stale id retires and the next round mints a new one. Otherwise the server's answer applies
      // (the words stay, their fingerprint differs from the pin's).
      const next = outcome ? await writeTransition(id, rec, step.lookup, undefined, outcome) : { ...rec, pin: undefined };
      if (!next || (!outcome && !writeRecord(id, next))) return "unsaved" as const;
      adopt(id, next);
      return result === "ack" ? ("arrived" as const) : ("retired" as const);
    });
    if (arrived === "arrived") return { ok: false, reason: "earlierArrived" };
    if (arrived === "pending") return { ok: false, reason: "held" };
    if (arrived === "unsaved") return { ok: false, reason: "notSaved" };
  }
  return { ok: false, reason: "changed" };
}

// ---------------------------------------------------------------- hooks: UI only, keyed by (s, a)

type Watch = { s: string; a: string; settle: (outcome: DraftOutcome | "gone") => void };
const watches = new Map<string, Set<Watch>>();

function settleWatches(id: string, rec: DraftRecord | null): void {
  const set = watches.get(id);
  if (!set) return;
  for (const watch of [...set]) {
    if (rec?.out && rec.out.entry.sendId === watch.s && rec.out.a === watch.a) continue;
    set.delete(watch);
    watch.settle(rec?.last && rec.last.s === watch.s && rec.last.a === watch.a ? rec.last.o : "gone");
  }
  if (set.size === 0) watches.delete(id);
}

/** Calls `settle` once, when attempt (s, a) is no longer this draft's send in flight: with its outcome, or "gone". */
export function watchDraftSend(id: string, s: string, a: string, settle: (outcome: DraftOutcome | "gone") => void): () => void {
  id = draftKey(id);
  const watch: Watch = { s, a, settle };
  const set = watches.get(id) ?? new Set<Watch>();
  set.add(watch);
  watches.set(id, set);
  settleWatches(id, forgottenDrafts.has(id) ? null : readStoredRecord(id));
  return () => { set.delete(watch); };
}

// ---------------------------------------------------------------- the journal the send delivery reads (send-delivery.ts)

export const draftJournal = {
  /** A time of zero means the only outstanding POST came back with a definitive refusal. */
  noteWaitingPost(entry: DraftJournalEntry, at = Date.now()): false | "only" | "earlier" {
    const id = entry.draft?.draftId;
    if (!id || !mine(id) || !entry.pressed) return false;
    const rec = lockedRecord(id);
    if (!rec?.pin || rec.pin.s !== entry.sendId || rec.out?.a !== entry.draft?.attemptId) return false;
    const next = { ...rec, pin: { ...rec.pin, post: { at, fp: waitingFingerprint(rec), pressed: entry.pressed } } };
    if (!writeRecord(id, next)) return false;
    adopt(id, next);
    return rec.pin.post?.at ? "earlier" : "only";
  },
  /** Under the delivery lock, publish only the exact attempt still held by this draft. */
  publish(entry: DraftJournalEntry): boolean {
    const id = entry.draft?.draftId;
    if (!id || !mine(id)) return false;
    const rec = lockedRecord(id);
    if (!rec?.out || rec.out.a !== entry.draft?.attemptId || rec.out.entry.sendId !== entry.sendId) return false;
    const next = { ...rec, out: { ...rec.out, entry: { ...rec.out.entry, level: undefined } } };
    if (!writeRecord(id, next)) return false;
    adopt(id, next);
    return true;
  },
  /** Every record's send in flight, read fresh. */
  entries(): DraftJournalEntry[] {
    const out: DraftJournalEntry[] = [];
    for (const id of recordIds()) {
      if (forgottenDrafts.has(id)) continue;
      const rec = readStoredRecord(id);
      if (!rec?.out) continue;
      out.push({
        ...rec.out.entry,
        draft: {
          draftId: id,
          attemptId: rec.out.a,
          text: rec.text,
          requestText: rec.out.entry.text,
          attachments: rec.att,
          ...(rec.out.entry.kind === "group" ? { channelMode: rec.mode } : {}),
          ...(rec.reply ? { replyToId: rec.reply } : {}),
        },
      });
    }
    return out;
  },
  /** Delivery's hooks for attempt (s, a), settled when that attempt is no longer the record's send in flight, from any
   * tab (A7): with its outcome, or "gone". */
  watch(entry: DraftJournalEntry, settle: (outcome: DraftOutcome | "gone") => void): () => void {
    const draftId = entry.draft?.draftId;
    if (!draftId || !entry.draft?.attemptId) return () => {};
    return watchDraftSend(draftId, entry.sendId, entry.draft.attemptId, settle);
  },
  /** Whether this attempt is still the record's send in flight (W1 wrote it; nothing else has settled it since). */
  holds(entry: DraftJournalEntry): boolean {
    const draftId = entry.draft?.draftId;
    if (!draftId || !mine(draftId) || entry.account !== subject || forgottenDrafts.has(draftId)) return false;
    const rec = readStoredRecord(draftId);
    return rec?.out?.entry.sendId === entry.sendId && rec.out.a === entry.draft?.attemptId;
  },
  settle(entry: DraftJournalEntry, outcome: DraftOutcome): Promise<boolean> {
    if (!entry.draft || entry.account !== ownerOf(entry.draft.draftId)) return Promise.resolve(false);
    return settleDraftSend(entry.draft.draftId, entry.sendId, entry.draft.attemptId, outcome);
  },
  /** A failed write only loses the count. */
  bump(entry: DraftJournalEntry): Promise<void> {
    const draftId = entry.draft?.draftId;
    if (!draftId || !mine(draftId) || entry.account !== subject) return Promise.resolve();
    return withDraftLock(() => {
      const rec = lockedRecord(draftId);
      if (!rec?.out || rec.out.entry.sendId !== entry.sendId || rec.out.a !== entry.draft?.attemptId) return;
      const next: DraftRecord = { ...rec, out: { ...rec.out, entry: { ...rec.out.entry, attempts: rec.out.entry.attempts + 1 } } };
      if (writeRecord(draftId, next)) adopt(draftId, next);
    });
  },
};

export type DraftJournal = typeof draftJournal;

// ---------------------------------------------------------------- cross-tab events

/** Another tab removed a record this tab knew (a deletion there, or storage cleared): the draft is gone here too (A2).
 * Unsaved edits are dropped, hooks settle "gone", and nothing is written for it again unless its owner re-validates. */
function goneRemotely(id: string): void {
  knownStored.delete(id);
  remoteGone.add(id);
  const entry = live.get(id);
  if (entry) entry.pending = null;
  adopt(id, null);
}

/** `removed`: the event itself says the key was removed (newValue null). Only a deletion removes a record key, so that
 * is a deletion even if this tab wrote the key again before the event arrived (C2): the payload wins over a re-read, and
 * a record this tab put back is removed again unless its conversation is still listed here. */
function heard(id: string, removed = false): void {
  if (!forgottenDrafts.has(id)) {
    if (removed) {
      goneRemotely(id);
      void withDraftLock(() => {
        if (!blocked(id)) return;
        try { getStore()!.removeItem?.(DRAFT_RECORD_PREFIX + id); } catch { /* best-effort */ }
      }).catch(() => undefined);
      return;
    }
    if (knownStored.has(id)) {
      let present = true;
      try { present = getStore()!.getItem(DRAFT_RECORD_PREFIX + id) !== null; } catch { present = true; }
      if (!present) { goneRemotely(id); return; }
    }
  }
  changed(id);
}

// A crash can leave records after the fence. Their timestamps keep them invisible until cleanup succeeds.
function purgeFenced(store: Store, account: string, through: number, signingOut = false): boolean {
  if (!store || !account) return false;
  const prefix = DRAFT_RECORD_PREFIX + account + ":";
  let ok = true;
  try {
    for (let i = (store.length ?? 0) - 1; i >= 0; i--) {
      const key = store.key?.(i);
      if (!key?.startsWith(prefix)) continue;
      const rec = parseRecord(store.getItem(key));
      if (!signingOut && (!rec || (rec.at ?? 0) > through)) continue;
      store.removeItem?.(key);
      if (store.getItem(key) !== null) ok = false;
    }
    const rows = readActiveOutbox(store);
    if (!rows) ok = false;
    else {
      // A command, an unsent Help Ask or a pending Send again from before the fence (a crash can stop the sign-out after the fence).
      // fencefix1 item 6: a reference-only Send again (resendNote, delayed D7) is a pending Send again too
      const remove = (e: ActiveEntry) => ("displayCommand" in e || (!e.keep && (e.noSteer || e.sendAction || e.resend || e.resendNote)))
        && e.account === account && (signingOut || e.at <= through);
      const next = rows.filter(e => !remove(e));
      if (rows.length !== next.length && (!writeUndraftedOutbox(store, next) || readActiveOutbox(store)?.some(remove) !== false)) ok = false;
    }
  } catch { ok = false; }
  invalidateFenced(account, through);
  return ok;
}

function invalidateFenced(account: string, through: number) {
  for (const id of new Set([...live.keys(), ...knownStored, ...watches.keys()])) {
    if (ownerOf(id) !== account) continue;
    const entry = live.get(id);
    if ((entry?.pending?.at ?? entry?.rec.at ?? 0) > through) continue;
    live.delete(id);
    knownStored.delete(id);
    pressing.delete(id);
    settleWatches(id, null);
    notify(id);
  }
}

export function resumeDrafts(): void {
  const account = subject;
  if (!account) return;
  const fences = readKeptObject(getStore(), SIGNED_OUT_KEY);
  if (!fences) {
    for (const id of live.keys()) if (mine(id)) changed(id);
    return;
  }
  const through = signedOutAt(account, fences);
  if (Number.isFinite(through)) {
    invalidateFenced(account, through);
    void withDraftLock(() => purgeFenced(getStore(), account, through));
  }
  for (const [id, entry] of live) {
    if (!mine(id)) continue;
    heard(id);
    if (entry.pending) schedulePersist(id);
  }
  void foldOrphanAttachments().then(checkPinnedDrafts).catch(() => undefined);
}

function onStorage(event: Event): void {
  const { key, newValue } = event as Event & { key?: string | null; newValue?: string | null };
  if (key == null || key === SIGNED_OUT_KEY) {
    const fences = readKeptObject(getStore(), SIGNED_OUT_KEY);
    if (fences) for (const account of Object.keys(fences)) invalidateFenced(account, signedOutAt(account, fences));
  }
  if (key === null || key === undefined) {
    for (const id of new Set([...live.keys(), ...watches.keys(), ...knownStored])) heard(id);
  } else if (typeof key === "string" && key.startsWith(DRAFT_RECORD_PREFIX)) {
    heard(key.slice(DRAFT_RECORD_PREFIX.length), newValue === null);
  }
  if (key == null || key === SIGNED_OUT_KEY || key === FAILED_SENDS_KEY || key === OUTBOX_KEY) {
    for (const [id, rows] of unstoredFailedSends) {
      const remaining = rows.filter(row => keptSendAllowed(row.account, row.at ?? 0));
      if (remaining.length) unstoredFailedSends.set(id, remaining);
      else unstoredFailedSends.delete(id);
    }
    publishFailedSends();
  }
  if (retryPending()) retryUnsettled();
}

try {
  const target = (globalThis as { window?: EventTarget }).window;
  if (target && typeof target.addEventListener === "function") {
    target.addEventListener("storage", onStorage);
    target.addEventListener("beforeunload", event => {
      if (!hasPendingDrafts()) return;
      event.preventDefault();
      event.returnValue = true;
    });
    target.addEventListener("pageshow", resumeDrafts);
    target.addEventListener("online", () => {
      publishFailedSends();
      if (retryPending()) retryUnsettled();
      resumeDrafts();
    });
  }
} catch { /* no window: a test or a worker */ }

// ---------------------------------------------------------------- failed-send retry list (undrafted sends)

export interface FailedComposerSend {
  id: string;
  sendId: string;
  text: string;
  requestText: string;
  replyToId?: string;
  threadId: string;
  channelMode?: "chat" | "goal";
  responderId?: string;
  account?: string;
  claimPermit?: string;
  at?: number;
}

// Only writes refused by storage live in this map. All stored rows are read fresh.
const unstoredFailedSends = new Map<string, FailedComposerSend[]>();
export function hasUnstoredFailedSends(): boolean {
  return unstoredFailedSends.size > 0;
}
const signOutFences = new Map<string, number>();
const failedSendListeners = new Set<() => void>();
let failedSendRevision = 0;
export const subscribeFailedSends = (listener: () => void) => {
  failedSendListeners.add(listener);
  return () => { failedSendListeners.delete(listener); };
};

export function publishFailedSends(): void {
  failedSendRevision += 1;
  for (const listener of failedSendListeners) listener();
}

function isFailedSend(value: unknown): value is FailedComposerSend {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const send = value as Record<string, unknown>;
  return (
    typeof send.id === "string" &&
    typeof send.sendId === "string" &&
    typeof send.text === "string" &&
    typeof send.requestText === "string" &&
    typeof send.threadId === "string" &&
    (send.replyToId === undefined || typeof send.replyToId === "string") &&
    (send.channelMode === undefined || send.channelMode === "chat" || send.channelMode === "goal") &&
    (send.responderId === undefined || typeof send.responderId === "string") &&
    (send.account === undefined || (typeof send.account === "string" && !!send.account)) &&
    (send.claimPermit === undefined || typeof send.claimPermit === "string") &&
    (send.at === undefined || typeof send.at === "number")
  );
}

export function keptOwnerAccount(profile?: { subject?: string; email?: string }): string | undefined {
  return profile?.subject || profile?.email || undefined;
}

export function matchesKeptAccount(stored: string | undefined, account?: string, legacyAccount?: string): stored is string {
  return Boolean(stored && (stored === account || stored === legacyAccount));
}

function signedOutAt(account: string, fences: Values): number {
  const stored = fences[account];
  return Math.max(typeof stored === "number" ? stored : -Infinity, signOutFences.get(account) ?? -Infinity);
}

function afterSignOut(store: Store): (account: string, at: number) => boolean {
  const fences = read(store, SIGNED_OUT_KEY);
  return (account, at) => {
    if (account) return at > signedOutAt(account, fences);
    // A later sign-out of a different device session cannot cancel a reserved send.
    const fence = signedOutAt("", fences);
    if (at > fence) return true;
    const claim = readClaim(store);
    const owner = deferredOwner(claim, at);
    return !!owner && typeof claim?.through === "number" && claim.through <= fence && at > signedOutAt(owner, fences);
  };
}

export function keptSendAllowed(account: string | undefined, at: number): boolean {
  return afterSignOut(getStore())(account ?? "", at);
}

function failedRows(value: unknown): FailedComposerSend[] {
  return Array.isArray(value) ? value.filter(isFailedSend) : [];
}

function readKeptObject(store: Store, key: string): Values | null {
  try {
    if (!store) return null;
    const parsed: unknown = JSON.parse(store.getItem(key) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Values : null;
  } catch { return null; }
}

const readFailedSends = (store: Store) => readKeptObject(store, FAILED_SENDS_KEY);

function storeFailedSends(store: Store, all: Values): boolean {
  if (!store) return false;
  const allowed = afterSignOut(store);
  for (const [id, rows] of Object.entries(all)) {
    if (!Array.isArray(rows)) continue;
    const remaining = rows.filter(row => !isFailedSend(row)
      || (!row.account && row.at === undefined) || allowed(row.account ?? "", row.at ?? 0));
    if (remaining.length === rows.length) continue;
    if (remaining.length) all[id] = remaining;
    else delete all[id];
  }
  try {
    if (!Object.keys(all).length && store.removeItem) store.removeItem(FAILED_SENDS_KEY);
    else store.setItem(FAILED_SENDS_KEY, JSON.stringify(all));
    return true;
  } catch { return false; }
}

function editFailedRows(id: string, change: (rows: FailedComposerSend[]) => FailedComposerSend[]): boolean {
  const store = getStore();
  const all = readFailedSends(store);
  if (!all) return false;
  const rows = failedRows(all[id]);
  const next = change(rows);
  if (next === rows || (!rows.length && !next.length)) return true;
  if (next.length) all[id] = next;
  else delete all[id];
  return storeFailedSends(store, all);
}

const sameKeptSend = (row: FailedComposerSend, entry: KeptSendEntry) =>
  row.sendId === entry.sendId && (row.account === entry.account || matchesKeptAccount(row.account, entry.keep?.lineAccount));

// Reserve a revocable permission before storing unowned words. A full store can still remove it.
function unownedPermit(store: Store): string | undefined {
  const permit = readKeptObject(store, CLAIM_PERMIT_KEY);
  if (!store || !permit) return;
  if (typeof permit.id === "string") return permit.id;
  const id = newSendId();
  try { store.setItem(CLAIM_PERMIT_KEY, JSON.stringify({ id })); } catch { return; }
  return id;
}

let revokedClaim: Values | undefined;

function readClaim(store: Store, first?: string): Values | null {
  const permit = readKeptObject(store, CLAIM_PERMIT_KEY);
  const request = readKeptObject(store, DEFERRED_CLAIM_KEY);
  if (!permit || !request) {
    if (store && first && !permit?.account && !request?.account) {
      // Never replace an unreadable record. The other one can remember the first reader.
      pauseClaim(store, first, permit, !!request);
    }
    return null;
  }
  if (permit.account && request.account && permit.account !== request.account) return null;
  return { ...permit, ...request };
}

function deferredOwner(claim: Values | null, at: number): string | undefined {
  return typeof claim?.account === "string" && typeof claim.through === "number" && at <= claim.through
    ? claim.account : undefined;
}

export function unclaimedKeptSend(store: Store, entry: KeptSendEntry): boolean {
  const claim = readClaim(store);
  return !!claim && (!entry.keep?.claimPermit || entry.keep.claimPermit === claim.id)
    && !deferredOwner(claim, entry.at);
}

function pauseClaim(store: NonNullable<Store>, account: string, permit: Values | null, requestReadable = true) {
  const paused = { id: permit?.id, account, through: Date.now() };
  const value = JSON.stringify(paused);
  if (requestReadable) {
    try { store.setItem(DEFERRED_CLAIM_KEY, value); return; } catch { /* try the reserved key */ }
  }
  if (permit) {
    try { store.setItem(CLAIM_PERMIT_KEY, value); return; } catch { /* storage full */ }
  }
  // Only the original page can finish the claim once quota returns.
  revokedClaim = paused;
  try { store.removeItem?.(CLAIM_PERMIT_KEY); } catch { /* storage refuses even removals */ }
}

/** Under the drafts lock, claim unowned failures before publishing the profile. */
export async function claimKeptLines(
  account: string,
  claimOutbox: (failure: (entry: KeptSendEntry) => boolean, owner: (at: number, permit?: string) => string | undefined) => void,
): Promise<boolean> {
  const store = getStore();
  let saved = readClaim(store, account);
  if (!store || !saved) return false;
  // Another tab may still be verifying an unowned failure when this profile arrives.
  if (!webLocks() && readActiveOutbox(store)?.some(entry => entry.keep && !entry.account)) {
    if (!saved.account && (saved.id || !revokedClaim)) pauseClaim(store, account, saved);
    await waitForDraftVerification();
    saved = readClaim(store, account);
    if (!saved) return false;
  }
  const deferred = !saved.id && !saved.account && revokedClaim ? revokedClaim : saved;
  // Neither unowned copy identifies the first reader after a restart. Save only the paused request.
  const pause = () => {
    if (!deferred.account) pauseClaim(store, account, deferred);
    return false;
  };
  const before = readFailedSends(store);
  if (!before) return pause();
  const owner = (at: number, permit?: string) => {
    if (permit && permit !== deferred.id) return;
    return deferredOwner(deferred, at) ?? account;
  };
  claimOutbox(entry => containsFailure(before, entry), owner);
  // Retirement may have removed a line. Only claim what is still on disk.
  const all = readFailedSends(store);
  const outbox = readActiveOutbox(store);
  if (!all || !outbox) return pause();
  const unclaimed = (row: FailedComposerSend) => !row.account && row.at !== undefined
    && owner(row.at, row.claimPermit)
    && !outbox.some(entry => entry.keep && entry.sendId === row.sendId && entry.at === row.at);
  const claim = (row: FailedComposerSend) => unclaimed(row) && keptSendAllowed(undefined, row.at!)
    ? { ...row, account: owner(row.at!, row.claimPermit) } : row;
  let changed = false;
  for (const [id, value] of Object.entries(all)) {
    if (!Array.isArray(value) || !value.some(row => isFailedSend(row) && unclaimed(row))) continue;
    all[id] = value.map(row => isFailedSend(row) ? claim(row) : row);
    changed = true;
  }
  if (changed && !storeFailedSends(store, all)) return pause();
  for (const [id, rows] of unstoredFailedSends) unstoredFailedSends.set(id, rows.map(claim));
  publishFailedSends();
  if (outbox.some(entry => entry.keep && !entry.account && owner(entry.at, entry.keep.claimPermit))) return pause();
  if (deferred.account) {
    try {
      store.removeItem?.(DEFERRED_CLAIM_KEY);
      store.removeItem?.(CLAIM_PERMIT_KEY);
      revokedClaim = undefined;
    } catch { return false; }
  }
  return true;
}

/** Under the drafts lock, preserve the original words before the outbox releases the send. */
export async function keepFailedWords(entry: KeptSendEntry, hold?: () => void): Promise<boolean> {
  const { keep, account, sendId, threadId, replyToId, at } = entry;
  if (!keep || blocked(keep.draftId) || !keptSendAllowed(account, at)) return true;
  const { draftId, text, channelMode, responderId } = keep;
  const claimPermit = account ? undefined : keep.claimPermit ?? unownedPermit(getStore());
  const row = { id: sendId, sendId, text, requestText: entry.text, replyToId, threadId, channelMode, responderId, account, at, claimPermit };
  const write = () => editFailedRows(draftId, rows => [...rows.filter(item => !sameKeptSend(item, entry)), row]);
  let written = Boolean(account || claimPermit) && write();
  if (written && !webLocks()) {
    hold?.();
    while (!blocked(draftId) && keptSendAllowed(account, at)) {
      await waitForDraftVerification();
      const all = readFailedSends(getStore());
      if (all && containsFailure(all, entry)) break;
      if (blocked(draftId) || !keptSendAllowed(account, at)) return true;
      // Another tab may already have settled or claimed this attempt while we waited.
      if (hold && !readActiveOutbox(getStore())?.some(item => item.sendId === sendId && item.at === at && item.account === account)) return false;
      written = !!all && write();
      if (!written) break;
    }
  }
  const memory = (unstoredFailedSends.get(draftId) ?? []).filter(item => !sameKeptSend(item, entry));
  if (!written && keptSendAllowed(account, at)) memory.push(row);
  if (memory.length) unstoredFailedSends.set(draftId, memory);
  else unstoredFailedSends.delete(draftId);
  publishFailedSends();
  return written;
}

export function keepWordsAtCallSource(entry: KeptSendEntry): void {
  void withDraftLock(() => keepFailedWords(entry));
}

function containsFailure(all: Values, entry: KeptSendEntry): boolean {
  return failedRows(all[entry.keep!.draftId]).some(item => sameKeptSend(item, entry) && item.at === entry.at);
}

export function hasKeptFailure(entry: KeptSendEntry): boolean | null {
  const store = getStore();
  const all = readFailedSends(store);
  if (!all) return null;
  if (!entry.account && !unclaimedKeptSend(store, entry)) return null;
  return containsFailure(all, entry);
}

/** Under the drafts lock, remove only the copy belonging to this send and account. */
export function retireKeptLine(entry: KeptSendEntry): boolean {
  const id = entry.keep!.draftId;
  const written = editFailedRows(id, rows => rows.filter(row => !sameKeptSend(row, entry)));
  if (written) {
    const memory = (unstoredFailedSends.get(id) ?? []).filter(row => !sameKeptSend(row, entry));
    if (memory.length) unstoredFailedSends.set(id, memory);
    else unstoredFailedSends.delete(id);
    publishFailedSends();
  }
  return written;
}

export function failedComposerSends(id: string, account?: string, legacyAccount?: string): FailedComposerSend[] {
  if (!account || blocked(id)) return [];
  const memory = unstoredFailedSends.get(id) ?? [];
  const stored = failedRows(readFailedSends(getStore())?.[id]);
  const outbox = new Set(activeOutbox().filter(entry => !entry.account || matchesKeptAccount(entry.account, account, legacyAccount)).map(entry => entry.sendId));
  const allowed = afterSignOut(getStore());
  const visible = new Map<string, FailedComposerSend>();
  for (const row of [...stored, ...memory]) {
    if (!matchesKeptAccount(row.account, account, legacyAccount) || !allowed(row.account, row.at ?? 0) || outbox.has(row.sendId)) continue;
    visible.delete(row.sendId);
    visible.set(row.sendId, row);
  }
  return [...visible.values()];
}

export function forgetFailedComposerSend(id: string, failedId: string, account?: string, legacyAccount?: string): Promise<boolean> {
  const keep = (row: FailedComposerSend) => row.id !== failedId
    || (row.account !== account && !matchesKeptAccount(row.account, legacyAccount));
  return withDraftLock(() => {
    const written = editFailedRows(id, rows => rows.filter(keep));
    const remaining = (unstoredFailedSends.get(id) ?? []).filter(keep);
    if (remaining.length) unstoredFailedSends.set(id, remaining);
    else unstoredFailedSends.delete(id);
    publishFailedSends();
    return written;
  });
}

export function useFailedComposerSends(id: string, account?: string, legacyAccount?: string): FailedComposerSend[] {
  const revision = useSyncExternalStore(subscribeFailedSends, () => failedSendRevision, () => 0);
  useEffect(() => {
    if (!account) return;
    void withDraftLock(() => {
      if (blocked(id)) return;
      const at = Date.now();
      if (!keptSendAllowed(account, at)) return;
      let claimed = false;
      const written = editFailedRows(id, rows => {
        const historical = (row: FailedComposerSend) => !row.account && row.at === undefined;
        claimed = rows.some(historical);
        return claimed ? rows.map(row => historical(row) ? { ...row, account, at } : row) : rows;
      });
      if (claimed && written) publishFailedSends();
    });
  }, [id, account, revision]);
  return failedComposerSends(id, account, legacyAccount).slice(-MAX_FAILED_SENDS_PER_DRAFT);
}

function keptForSignOut(claim: Values | null, account?: string, legacyAccount?: string) {
  return (row: Pick<FailedComposerSend, "account" | "at">) => {
    if (row.account) return matchesKeptAccount(row.account, account, legacyAccount);
    if (!claim || row.at === undefined) return false;
    const owner = deferredOwner(claim, row.at);
    return !owner || matchesKeptAccount(owner, account, legacyAccount);
  };
}

export function useHasKeptSends(account?: string, legacyAccount?: string): boolean {
  useSyncExternalStore(subscribeFailedSends, () => failedSendRevision, () => 0);
  const rows = [...Object.values(readFailedSends(getStore()) ?? {}).flatMap(failedRows), ...[...unstoredFailedSends.values()].flat()];
  const allowed = afterSignOut(getStore());
  const belongs = keptForSignOut(readClaim(getStore()), account, legacyAccount);
  return rows.some(row => belongs(row) && allowed(row.account ?? "", row.at ?? 0))
    || activeOutbox().some(entry => entry.keep && belongs(entry) && allowed(entry.account ?? "", entry.at));
}

/** An earlier version's signed outbox rows still replay (send-delivery's old rows); unsigned and kept rows stay in place. */
function clearOldUnsent(store: Store, owned: (entry: ActiveEntry) => boolean): boolean {
  let rows: unknown;
  try { rows = JSON.parse(store?.getItem(OLD_OUTBOX_KEY) ?? "[]"); } catch { return true; }
  if (!Array.isArray(rows)) return true;
  const remaining = rows.filter(row => unsignedRow(row) || !isEntryShape(row) || (row as ActiveEntry).keep || !owned(row as ActiveEntry));
  if (remaining.length === rows.length) return true;
  try { store?.setItem(OLD_OUTBOX_KEY, JSON.stringify(remaining)); return true; } catch { return false; }
}

export function clearKeptSendsForSignOut(account: string, legacyAccount?: string): Promise<boolean> {
  questionDrafts.clear();
  return withDraftLock(() => {
    const store = getStore();
    const claim = readClaim(store);
    if (!claim) return false;
    const belongs = keptForSignOut(claim, account, legacyAccount);
    const at = Date.now();
    // The empty key fences recent sends that were kept before identity arrived.
    const accounts = new Set(["", account, legacyAccount || account]);
    for (const owner of accounts) signOutFences.set(owner, Math.max(at, signOutFences.get(owner) ?? -Infinity));
    const fence = () => {
      const all = readKeptObject(store, SIGNED_OUT_KEY);
      if (!store || !all) return false;
      try {
        for (const owner of accounts) all[owner] = signedOutAt(owner, all);
        store.setItem(SIGNED_OUT_KEY, JSON.stringify(all));
        return true;
      } catch { return false; }
    };
    const fenced = fence();
    if (!fenced && subject && account === subject) return false;
    const draftsCleared = !account || !fenced || purgeFenced(store, account, at, true);
    // Help's box and kept question (HelpAsk.tsx) are this account's too, whether or not Help was ever opened.
    const helpCleared = [account, legacyAccount].every(owner => !owner || ["murage.help.draft:", "murage.help.record:"].every(prefix => {
      try { store?.removeItem?.(prefix + owner); return store?.getItem(prefix + owner) == null; } catch { return false; }
    }));
    const all = readFailedSends(store);
    let linesCleared = Boolean(all);
    if (all) {
      let changed = false;
      for (const id of Object.keys(all)) {
        const before = failedRows(all[id]);
        const rows = before.filter(row => !belongs(row));
        if (rows.length === before.length) continue;
        changed = true;
        if (rows.length) all[id] = rows;
        else delete all[id];
      }
      if (changed) linesCleared = storeFailedSends(store, all);
    }
    const outbox = readActiveOutbox(store);
    // An unsent Help Ask (noSteer) or a pending Send again (sendAction, a legacy resend, or a reference-only one: resendNote), stamped with
    // its account, is this account's unsent message too.
    const unsent = (entry: ActiveEntry) => Boolean(entry.keep || ((entry.noSteer || entry.sendAction || entry.resend || entry.resendNote) && entry.account));
    const remaining = outbox?.filter(entry => !unsent(entry) || !belongs(entry));
    const outboxCleared = Boolean(outbox && remaining
      && (remaining.length === outbox.length || writeUndraftedOutbox(store, remaining))) && clearOldUnsent(store, entry => unsent(entry) && belongs(entry));
    for (const [id, rows] of unstoredFailedSends) {
      const remaining = rows.filter(row => !belongs(row));
      if (remaining.length) unstoredFailedSends.set(id, remaining);
      else unstoredFailedSends.delete(id);
    }
    // A deletion can make room for the cross-tab fence.
    const durablyFenced = fenced || fence();
    if (linesCleared && outboxCleared && (!claim.account || claim.account === account)) {
      try {
        store?.removeItem?.(DEFERRED_CLAIM_KEY);
        store?.removeItem?.(CLAIM_PERMIT_KEY);
        revokedClaim = undefined;
      } catch { return false; }
    }
    publishFailedSends();
    return durablyFenced && draftsCleared && helpCleared && linesCleared && outboxCleared;
  });
}

/** A server receipt can also arrive after the outbox gave up and returned the words. */
export function retireUnheldRetryItems(sendIds: ReadonlySet<string>, account?: string, legacyAccount?: string): void {
  if (!sendIds.size) return;
  void withDraftLock(() => {
    const store = getStore();
    const all = readFailedSends(store);
    const liveKept = new Set(activeOutbox(store).filter(entry => entry.keep).map(entry => entry.sendId));
    const keep = (row: FailedComposerSend) => !sendIds.has(row.sendId) || liveKept.has(row.sendId) || (row.account !== undefined && !matchesKeptAccount(row.account, account, legacyAccount));
    let changed = false;
    for (const id of Object.keys(all ?? {})) {
      const rows = failedRows(all![id]);
      const next = rows.filter(keep);
      if (next.length === rows.length) continue;
      changed = true;
      if (next.length) all![id] = next;
      else delete all![id];
    }
    if (changed && all) storeFailedSends(store, all);
    for (const [id, rows] of unstoredFailedSends) {
      const next = rows.filter(keep);
      if (next.length === rows.length) continue;
      changed = true;
      if (next.length) unstoredFailedSends.set(id, next);
      else unstoredFailedSends.delete(id);
    }
    if (changed) publishFailedSends();
  });
}

/** The sends the server currently shows as refused chips: refused(s) on any record that holds one (the chip owns those
 * words), and their retry-list items go. Only a confirmed chip ever reaches refused(s). */
export function noteRefusedChips(sendIds: ReadonlySet<string>, account?: string, legacyAccount?: string): void {
  if (!sendIds.size) return;
  retireUnheldRetryItems(sendIds, account, legacyAccount);
  if (account && account !== subject) return;
  const holders = recordIds().filter((id) => {
    const rec = readStoredRecord(id);
    return Boolean(rec && ((rec.out && sendIds.has(rec.out.entry.sendId)) || (!rec.out && rec.pin && sendIds.has(rec.pin.s))));
  });
  for (const id of holders) {
    const rec = readStoredRecord(id);
    const s = rec?.out?.entry.sendId ?? rec?.pin?.s;
    if (s) void settleDraftSend(id, s, undefined, "refused");
  }
}

/** A refused chip for this send was confirmed (or the person pressed its Send again or dismissed it). */
export function releaseRecoveredSend(sendId: string, options: { includeFrozen?: boolean; account?: string; legacyAccount?: string } = {}): void {
  noteRefusedChips(new Set([sendId]), options.account, options.legacyAccount);
}

// ---------------------------------------------------------------- delete

/** What was deleted. Composer drafts are keyed `bot:<bot>:<thread>` (and the
 * older `bot:<bot>`) or `group:<channel>:<thread>`. */
export type DeletedDraftOwner = { threadId: string } | { botId: string } | { groupId: string };

export function draftBelongsTo(draftId: string, owner: DeletedDraftOwner): boolean {
  if ("threadId" in owner) return /^(bot|group):[^:]+:/.test(draftId) && draftId.endsWith(`:${owner.threadId}`);
  if ("botId" in owner) return draftId === `bot:${owner.botId}` || draftId.startsWith(`bot:${owner.botId}:`);
  return draftId.startsWith(`group:${owner.groupId}:`);
}

export function sendBelongsTo(entry: DraftOutboxEntry, owner: DeletedDraftOwner): boolean {
  if ("threadId" in owner) return entry.threadId === owner.threadId;
  if ("botId" in owner) return entry.kind === "bot" && entry.botId === owner.botId;
  return entry.kind === "group" && entry.groupId === owner.groupId;
}

/** Remove owned records immediately. Only rewrite the shared failed list and outbox
 * under the lock, so deletion cannot overwrite another tab's newly saved send. */
export function forgetDeletedDrafts(owner: DeletedDraftOwner, store: Store = getStore()): Promise<void> {
  forgetQuestionDrafts(owner);
  const ids = new Set<string>();
  const records = store;
  const removeRecords = () => {
    for (const key of storeKeys(records)) {
      if (!key.startsWith(DRAFT_RECORD_PREFIX)) continue;
      const id = key.slice(DRAFT_RECORD_PREFIX.length);
      if (!draftBelongsTo(logicalId(id), owner)) continue;
      ids.add(id);
      try { records?.removeItem?.(key); } catch { /* best-effort */ }
    }
  };
  // At once (this tab writes nothing for them again), and once more under the lock (A2): a tab that read the record
  // before this removal and writes it back inside its own locked section is undone by the locked removal after it.
  removeRecords();
  for (const id of [...live.keys(), ...unstoredFailedSends.keys(), ...watches.keys(), ...knownStored]) if (draftBelongsTo(logicalId(id), owner) || draftBelongsTo(id, owner)) ids.add(id);
  for (const id of ids) {
    forgottenDrafts.add(id);
    knownStored.delete(id);
    unstoredFailedSends.delete(id);
    live.delete(id);
    adopt(id, null);
  }
  return withDraftLock(() => {
    removeRecords();
    const all = readFailedSends(store);
    if (all) {
      const owned = Object.keys(all).filter(id => draftBelongsTo(id, owner));
      for (const id of owned) {
        forgottenDrafts.add(id);
        delete all[id];
      }
      if (owned.length) storeFailedSends(store, all);
    }
    const outbox = activeOutbox(store);
    const remaining = outbox.filter(entry => {
      if (!entry.keep) return !sendBelongsTo(entry, owner);
      if (!draftBelongsTo(entry.keep.draftId, owner)) return true;
      forgottenDrafts.add(entry.keep.draftId);
      return false;
    });
    if (remaining.length !== outbox.length) writeUndraftedOutbox(store, remaining);
    clearOldUnsent(store, entry => sendBelongsTo(entry, owner));
    publishFailedSends();
  }).catch(() => undefined);
}

// ---------------------------------------------------------------- hooks

function useDraftView(id: string): DraftView {
  id = draftKey(id);
  const subscribe = useCallback((listener: () => void) => subscribeDraft(id, listener), [id]);
  const snapshot = useCallback(() => readComposerDraft(id), [id]);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** A conversation's complete composer draft: [text, setText, attachments, setAttachments, questionHandle]. Edits go to this tab's live
 * draft synchronously (functional updates read it, never a stale render) and are persisted under the lock. */
export function useComposerDraft(
  id: string,
): [string, (next: string, handle?: string) => void, Attachment[], (next: SetStateAction<Attachment[]>) => void, string?] {
  const view = useDraftView(id);
  const setText = useCallback((next: string, handle?: string) => { setComposerDraftText(id, next, false, handle); }, [id]);
  const setAttachments = useCallback((next: SetStateAction<Attachment[]>) => { setComposerDraftAttachments(id, next); }, [id]);
  return [view.text, setText, view.att, setAttachments, view.questionHandle];
}

/** Goal mode belongs to the draft (its record), so every tab and a reload agree. */
export function useComposerChannelMode(id: string): [ChannelMode, (next: SetStateAction<ChannelMode>) => void] {
  const view = useDraftView(id);
  const set = useCallback((next: SetStateAction<ChannelMode>) => {
    const value = typeof next === "function" ? next(readComposerDraft(id).mode) : next;
    setComposerDraftMode(id, value);
  }, [id]);
  return [view.mode, set];
}

/** The reply target lives in the draft record, so its fingerprint and the clear rule agree in every tab. */
export function useReplyDraft<T extends { id: string }>(
  _threadId: string,
  draftId: string,
  messages: T[],
) {
  draftId = draftKey(draftId);
  const view = useDraftView(draftId);
  const [picked, setPicked] = useState<{ draftId: string; message: T } | null>(null);
  const replyTo = view.reply
    ? (messages.find((message) => message.id === view.reply) ?? (picked?.draftId === draftId && picked.message.id === view.reply ? picked.message : null))
    : null;
  const selectReply = useCallback((message: T) => {
    if (setComposerDraftReply(draftId, message.id)) setPicked({ draftId, message });
  }, [draftId]);
  const clearReply = useCallback(() => { setComposerDraftReply(draftId, undefined); }, [draftId]);
  // The acknowledgement clears the reply with the words (in the record); nothing is left to consume or restore.
  const consumeReply = useCallback(() => { setPicked(null); }, []);
  const restoreReply = useCallback((_message: T, _targetThreadId: string) => {}, []);
  // `replyId` is set even when its message is not among `messages`: the send carries it, so the view must show it (useReplyTarget).
  return { replyTo, replyId: view.reply, selectReply, clearReply, consumeReply, restoreReply };
}
