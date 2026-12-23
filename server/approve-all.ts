// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// APPROVE-ALL (design rev 3, designs/APPROVE-ALL-1016.md): the pure parts of "Approve all" in Inbox > Approvals.
//
// - bulkEligibility: a positive allowlist, fail closed. A card qualifies only when every fact the server wrote on it
//   when it opened says it is an ordinary one-time step in a turn the owner started. The preview uses it, and the
//   respond path re-runs it on the live card before anything is answered (design 6.2 step 1b).
// - ApproveAllBatches: the frozen list. A preview makes a batch bound to the device and surface that asked; it is
//   burned on the first apply that passes the proof. It has no clock: each card is re-checked by digest at apply.
// - CaptureResponse: the sink a bulk answer writes its reply to, so Approve all answers each card through the very
//   same respond function the card's own button uses (design 6.1).
//
// The grant never widens: every approval is the "Allow once" the owner would tap. Nothing is remembered.
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import type { CardReason } from "../shared/fold-scopes.ts";
import { APPROVE_ALL_THREAD, type BatchLine } from "../shared/approval-digest.ts";
import { bulkKindKey as sharedBulkKindKey, type BulkKind } from "../shared/bulk-kind.ts";

/** Batches held at once, across every device (a flood evicts the oldest). */
export const APPROVE_ALL_MAX_BATCHES = 64;
export const BATCH_ID = /^aab-[0-9a-f]{32}$/;

/** The Inbox lists that offer Approve all: Approvals, and Needs you (`decisions`). */
export const APPROVE_ALL_VIEWS = ["approvals", "decisions"] as const;
/** RESIDUALS-1018-B row 6 (APPROVALS-SIMPLE Medium): the Inbox list a press was made over, the same query the screen
 *  read (view, search, page, page size, Show snoozed, and the page's cursor). The preview reads exactly that page, so
 *  Needs you page 2+ and a snoozed ok row on Show snoozed are previewed rather than always "The list changed". */
export interface PreviewScreen { view: (typeof APPROVE_ALL_VIEWS)[number]; query: string; page: number; pageSize: number; includeSnoozed: boolean; after?: string }
/** An empty body (an older caller): Approvals page 0, as before. */
export const PREVIEW_DEFAULT_SCREEN: Readonly<PreviewScreen> = { view: "approvals", query: "", page: 0, pageSize: 100, includeSnoozed: false };
/** The preview body's `screen`, checked with the Inbox's own bounds; null for anything malformed (the route says 400). */
export function previewScreen(body: unknown): PreviewScreen | null {
  const raw = body && typeof body === "object" && !Array.isArray(body) ? (body as { screen?: unknown }).screen : undefined;
  if (raw === undefined) return { ...PREVIEW_DEFAULT_SCREEN };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { view, query = "", page, pageSize, includeSnoozed, after } = raw as Record<string, unknown>;
  if (!(APPROVE_ALL_VIEWS as readonly unknown[]).includes(view)) return null;
  if (typeof query !== "string" || query.length > 200) return null;
  if (typeof page !== "number" || !Number.isInteger(page) || page < 0 || page > 100_000) return null;
  if (typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return null;
  if (typeof includeSnoozed !== "boolean") return null;
  if (after !== undefined && (typeof after !== "string" || after.length > 12_000)) return null;
  return { view: view as PreviewScreen["view"], query, page, pageSize, includeSnoozed, ...(after ? { after } : {}) };
}

/** Rev 3.3 U1: what a preview body asks for. `thread`: the chat's own thread and the request ids it shows. */
export type PreviewScope =
  | { kind: "screen"; screen: PreviewScreen }
  | { kind: "thread"; threadId: string; requestIds: string[] }
  | { kind: "triage"; proposalId: string }
  | { kind: "bad"; code: "bad_scope" | "bad_screen" };
const THREAD_ID = /^[\w:.-]+$/;
export const THREAD_PREVIEW_MAX_IDS = 200;
/** The preview body: `{screen}` (or empty: Approvals page 0) or `{thread:{threadId, requestIds}}`, never both. Group threads are `group:<id>`. */
export function previewScope(body: unknown): PreviewScope {
  const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  const hasThread = record?.thread !== undefined;
  // CHIEF-TRIAGE-1023 section 6: exactly one of screen / thread / triage
  if (record?.triage !== undefined) {
    if (hasThread || record.screen !== undefined) return { kind: "bad", code: "bad_scope" };
    const raw = record.triage;
    const id = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).proposalId : undefined;
    return typeof id === "string" && /^tp-[0-9a-f]{32}$/.test(id) ? { kind: "triage", proposalId: id } : { kind: "bad", code: "bad_scope" };
  }
  if (hasThread && record?.screen !== undefined) return { kind: "bad", code: "bad_scope" };
  if (!hasThread) {
    const screen = previewScreen(body);
    return screen ? { kind: "screen", screen } : { kind: "bad", code: "bad_screen" };
  }
  const raw = record!.thread;
  const bad = { kind: "bad", code: "bad_scope" } as const;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad;
  const { threadId, requestIds } = raw as Record<string, unknown>;
  if (typeof threadId !== "string" || threadId.length < 1 || threadId.length > 200 || !THREAD_ID.test(threadId) || threadId === APPROVE_ALL_THREAD) return bad;
  if (!Array.isArray(requestIds) || requestIds.length < 1 || requestIds.length > THREAD_PREVIEW_MAX_IDS) return bad;
  if (!requestIds.every((id) => typeof id === "string" && id.length >= 1 && id.length <= 256) || new Set(requestIds).size !== requestIds.length) return bad;
  return { kind: "thread", threadId, requestIds: requestIds as string[] };
}

/** Why a card stays for one-by-one. Content free: the sheet words each key (batch B). */
export type BulkReasonKey =
  | "always-ask" | "pay" | "message" | "delete" | "needs-look" | "held" | "unattended"
  | "truncated" | "local-computer" | "routine" | "origin" | "not-approval" | "not-open" | "sensitive" | "orphaned";

/** Every verdict source has an explicit answer, so a new source cannot reach Approve all without a decision here.
 *  null: the source may qualify (only an ordinary card no grant answered). Anything else: the reason it stays. */
export const BULK_REASON: Readonly<Record<CardReason, BulkReasonKey | null>> = {
  "owner-switch": "held",
  "no-grant": null,
  "always-ask": "always-ask",
  narrow: "held",
  "stop-line": "held",
  "destructive-guard": "held",
  "sensitive-guard": "sensitive",
  "prompt-guard": "held",
  "outside-turn": "held",
  "unread-call": "held",
  "unattended-block": "unattended",
  "local-computer-block": "local-computer",
  // APPROVALS-SIMPLE-1018 section 4: an ordinary step of the owner's attended routine run is the same yes as any row
  "routine-allow": null,
  "question-tool": "not-approval",
  question: "not-approval",
  // sources that answer without a card; a card that carries one anyway is not ordinary
  "always-allow": "held",
  "exact-command": "held",
  "auto-mode": "held",
  "full-access": "held",
  "no-limits": "held",
  "own-workspace": "held",
  "own-files": "held",
  "own-tool-results": "held",
  "project-work-roots": "held",
  // the owner asked to see every change: each card is answered on its own
  "project-ask": "held",
  "own-unasked": "held",
  "task-allowance": "held",
};

/** NOLIM R7: the classes whose owner cards Approve all admits under No limits (the held and sensitive classes), N2 apart. */
const NO_LIMITS_BULK: ReadonlySet<string> = new Set(["always-ask", "destructive-guard", "sensitive-guard", "prompt-guard", "outside-turn", "unread-call", "no-grant"]);

export type BulkVerdict = { ok: true } | { ok: false; reasonKey: BulkReasonKey };
const no = (reasonKey: BulkReasonKey): BulkVerdict => ({ ok: false, reasonKey });
function stopNo(value: unknown): BulkVerdict {
  const kind = value && typeof value === "object" ? (value as Record<string, unknown>).kind : undefined;
  return kind === "pay" ? no("pay") : kind === "delete" ? no("delete") : no("message");
}
const has = (record: Record<string, unknown>, key: string): boolean => record[key] !== undefined && record[key] !== null && record[key] !== false;

/** Design 2: may Approve all give this card the owner's Allow once? Read only from facts the server wrote; `lowRisk`
 *  is advisory and never read. Anything missing, unknown or malformed stays for one-by-one. */
export function bulkEligibility(card: unknown, requestId: string): BulkVerdict {
  if (!card || typeof card !== "object" || Array.isArray(card)) return no("not-open");
  const c = card as Record<string, unknown>;
  if (typeof requestId !== "string" || !requestId || c.requestId !== requestId) return no("not-open");
  if (c.answered !== undefined && c.answered !== null) return no("not-open");
  if (has(c, "dismissed") || has(c, "expired") || has(c, "orphaned")) return no("not-open");
  // questions, folder trust, intake, setup and other cards that are not a tool approval
  if (has(c, "questions") || has(c, "folderTrust") || has(c, "intake") || has(c, "setup") || has(c, "answerAsSend")) return no("not-approval");
  if (has(c, "routineRequest")) return no("routine");
  if (has(c, "botReviewId")) return no("needs-look");
  if (has(c, "skillRequest") || has(c, "libraryAdd")) return no("needs-look");
  if (typeof c.tool !== "string" || !c.tool) return no("not-approval");
  if (/^(?:image|publish|limit|email)-/.test(requestId)) return no("needs-look");
  if (c.kind !== undefined) return c.kind === "email-send" ? no("message") : no("needs-look");
  for (const twin of ["emailSend", "publish", "mcpEnable", "emailTrustOffer", "limitOffer", "browserSetup"]) {
    if (has(c, twin)) return twin === "emailSend" ? no("message") : no("needs-look");
  }
  if (c.browserCardKind !== undefined) return c.browserCardKind === "delete" ? no("delete") : no("message");
  if (has(c, "unattended")) return no("unattended");
  if (has(c, "toolInputTruncated")) return no("truncated");
  // The decision journal's bounded projection stores an absent optional field as null.
  // An actual scope (or any malformed non-null value) still needs its own approval.
  if (c.approvalScope !== undefined && c.approvalScope !== null) return no("local-computer");
  const cls = c.cardClass;
  // older cards carry no class: never
  if (!cls || typeof cls !== "object" || Array.isArray(cls)) return no("held");
  const k = cls as Record<string, unknown>;
  if (typeof k.reason !== "string" || !Object.prototype.hasOwnProperty.call(BULK_REASON, k.reason)) return no("held");
  // NOLIM 1.0.19 (R7): under No limits the finalizer wrote the card's N2 class and initiator at open (cardClass.noLimits). A wipe
  // (n2) never goes in bulk, the same predicate in preview and apply; the owner's own held and sensitive cards do. A card with
  // no such record (legacy) is approved one by one.
  const nl = k.noLimits && typeof k.noLimits === "object" && !Array.isArray(k.noLimits) ? k.noLimits as Record<string, unknown> : undefined;
  if (nl?.n2 === true) return no("always-ask"); // M-bulk
  const nlOwner = nl !== undefined && nl.n2 === false && (nl.initiator === "owner" || nl.initiator === "owner-channel" || nl.initiator === "routine") && NO_LIMITS_BULK.has(k.reason);
  // APPROVALS-SIMPLE-1018 section 4 (Astra r1 H2): no early ok. The one always-ask card that walks on is an `unreadable`
  // hit whose open-time hard read came back clear; a held read stays with what it hit; every wipe rule stays.
  const reader = k.reason === "always-ask" && k.rule === "unreadable";
  if (!nlOwner && k.reason === "always-ask" && !reader) {
    if (k.rule === "unreadable-held") return k.stop !== undefined ? stopNo(k.stop) : k.ruleHeld === "sensitive" ? no("sensitive") : k.ruleHeld === "destructive" ? no("delete") : no("held");
    return no("always-ask");
  }
  if (k.stop !== undefined) return stopNo(k.stop);
  const byReason = nlOwner || reader ? null : BULK_REASON[k.reason as CardReason];
  if (byReason !== null) return no(byReason);
  // a webhook, a group or someone else's message stays out even when its origin reads `routine`; the owner's own channel
  // message (the run's trigger, stamped at open as `owner-channel`) is the owner's own unattended work (c25)
  if (k.unattended !== false && k.origin !== "owner-channel") return no("unattended");
  if (k.scope !== undefined) return no("local-computer");
  // the owner's own turn, the owner's own DM to the bot, or the owner's attended routine run (Astra r1 H6)
  if (k.origin !== "owner" && k.origin !== "owner-channel" && k.origin !== "routine") return no("origin");
  // the reader's own hold note ("Auto mode couldn't answer this one") is that admitted hold; any other stays
  if (has(c, "held") && !reader && !nlOwner) return no("held");
  return { ok: true };
}

/** The plain kind of a qualifying card, as a key the sheet words (batch B): never English here. */
export function bulkKindKey(tool: string): BulkKind {
  return sharedBulkKindKey(tool);
}

/** The special cards Approve all never answers, in respondToCard's own branch order (design 6.2). */
export const BULK_SPECIAL_KINDS = ["highlevel", "limit", "email", "question", "skill", "routine", "peer", "extension", "host-consent"] as const;
export type BulkSpecialKind = (typeof BULK_SPECIAL_KINDS)[number];
/** One read-only probe per special kind: each is the live predicate that kind's own branch in respondToCard tests. */
export type BulkSpecialProbes = { readonly [K in BulkSpecialKind]: () => boolean };
/** The second fence (GrokBuild ruling 11-03): in bulk, respondToCard asks this once, right after the live re-read and before
 *  any resolver, attempt record or await. Synchronous; the first kind that matches, in branch order, refuses the card. A probe
 *  that throws propagates (nothing is answered). bulkEligibility already keeps these cards out of the preview. */
export function bulkSpecialRefusal(probes: BulkSpecialProbes): `special-card:${BulkSpecialKind}` | null {
  for (const kind of BULK_SPECIAL_KINDS) if (probes[kind]()) return `special-card:${kind}`;
  return null;
}

export interface BatchCard { threadId: string; requestId: string; digest: string }
export interface ApproveAllBatch {
  batchId: string;
  /** "desktop", or "app:<deviceId>" for the paired phone that asked */
  surface: string;
  deviceId: string | null;
  cards: BatchCard[];
  /** burned by the first apply that passed the proof */
  used?: true;
  /** `thread:<threadId>` for a chat's Approve all (Rev 3.3 U3); absent for the Inbox screen. */
  scope?: string;
}

/** Design 1 and 7.4: the frozen list, held in memory only. */
export class ApproveAllBatches {
  private readonly batches = new Map<string, ApproveAllBatch>();
  private readonly newId: () => string;
  constructor(deps: { id?: () => string } = {}) {
    this.newId = deps.id ?? (() => `aab-${randomBytes(16).toString("hex")}`);
  }

  create(surface: string, deviceId: string | null, cards: BatchCard[], scope?: string): ApproveAllBatch {
    while (this.batches.size >= APPROVE_ALL_MAX_BATCHES) this.batches.delete(this.batches.keys().next().value!);
    const batch: ApproveAllBatch = { batchId: this.newId(), surface, deviceId, cards, ...(scope ? { scope } : {}) };
    this.batches.set(batch.batchId, batch);
    return batch;
  }

  /** Design 7.4 step 2: the batch exists, is not burned and is bound to this surface; the ticked ids are
   *  unique and all in it. Returns the ticked cards in preview order. */
  open(batchId: unknown, surface: string, requestIds: unknown): { ok: true; batch: ApproveAllBatch; ticked: BatchCard[] } | { ok: false; code: string } {
    if (typeof batchId !== "string" || !BATCH_ID.test(batchId)) return { ok: false, code: "batch_unknown" };
    const batch = this.batches.get(batchId);
    if (!batch) return { ok: false, code: "batch_unknown" };
    if (batch.used) return { ok: false, code: "batch_used" };
    if (batch.surface !== surface) return { ok: false, code: "batch_unknown" };
    if (!Array.isArray(requestIds) || requestIds.length < 1) return { ok: false, code: "bad_selection" };
    if (!requestIds.every((id) => typeof id === "string") || new Set(requestIds).size !== requestIds.length) return { ok: false, code: "bad_selection" };
    const wanted = new Set(requestIds as string[]);
    const ticked = batch.cards.filter((card) => wanted.has(card.requestId));
    if (ticked.length !== wanted.size) return { ok: false, code: "bad_selection" };
    // a thread batch answers only cards of its own thread (Rev 3.3 U3)
    if (batch.scope?.startsWith("thread:") && ticked.some((card) => `thread:${card.threadId}` !== batch.scope)) return { ok: false, code: "bad_selection" };
    return { ok: true, batch, ticked };
  }

  /** Design 7.4 step 4: once burned, no apply with this id is taken again. */
  burn(batchId: string): void {
    const batch = this.batches.get(batchId);
    if (batch) batch.used = true;
  }
}

export const batchLines = (cards: readonly BatchCard[]): BatchLine[] => cards.map((card) => [card.threadId, card.requestId, card.digest] as const);

/** The reply sink a bulk answer writes to (design 6.1): records status and body and emits `finish`, as a real
 *  ServerResponse does after `end`, so answeredWhere.attempt drops a refused attempt exactly as on a single answer. */
export class CaptureResponse extends EventEmitter {
  statusCode = 200;
  body: Record<string, unknown> | null = null;
  ended = false;
  writeHead(status: number): this { this.statusCode = status; return this; }
  setHeader(): this { return this; }
  end(data?: unknown): this {
    if (this.ended) return this;
    this.ended = true;
    try { this.body = typeof data === "string" ? JSON.parse(data) as Record<string, unknown> : null; } catch { this.body = null; }
    this.emit("finish");
    return this;
  }
}

/** What the apply route hands respondToCard for one card of a batch (design 6.2, 6.3). */
export interface BulkCard {
  batchId: string;
  batchSize: number;
  /** the card's digest taken at preview, and for a phone the digest the batch proof signed for it */
  previewDigest: string;
  /** the batch proof passed freshAuth.check (phone) */
  proven: boolean;
  /** the batch was asked for and applied from the desktop app */
  desktop: boolean;
  /** Current companion scope for a triage card, read again after pre-answer awaits. */
  stillVisible?: () => boolean;
}
