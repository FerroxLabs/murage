// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// CHIEF-TRIAGE-1023 (designs/CHIEF-TRIAGE-1023.md r3): the Chief sorts the teammate cards the owner asked about and the
// owner confirms each one on a review the server builds. Everything here is plain code over small dependency interfaces,
// so the real Store, the real ApproveAllBatches and the real bulkEligibility run in the tests; server/index.ts is wiring.
//
// Owners, each side. Chief side (producer): the two bot tools, TriageRefs, TriageProposals, the proposal message and
// GET /api/triage/<id>; owner: the 1.0.23 T5 builder lane. Owner side (consumer): the triage scope of the Approve all
// preview/apply routes and src/components/TriageReview.tsx; owner: the same lane. Policy: Sean (O42-O49).
import { randomBytes } from "node:crypto";
import { type ApproveAllBatches, type BatchCard, type BulkReasonKey, type BulkVerdict } from "./approve-all.ts";
import { bulkEligibility, bulkKindKey } from "./approve-all.ts";
import { resolveCard, storeDeps, type CardDeps, type ThreadStore } from "./approve-all-thread.ts";
import { approvalDigestSync } from "./approval-fresh-auth.ts";
import { accessRoleBinding } from "./bot-access-role.ts";
import { mayReviewAccessStatus } from "./bot-access.ts";
import { inertBot, type BotRecord, type Message, type Store } from "./store.ts";
import { senderWithheld } from "./transcript-page.ts";
import type { BulkKind } from "../shared/bulk-kind.ts";

export const TRIAGE_TTL_MS = 30 * 60_000;
export const TRIAGE_REF_TTL_MS = 10 * 60_000;
export const TRIAGE_MAX_PROPOSALS = 64;
export const TRIAGE_MAX_REFS = 200;
export const TRIAGE_LIST_MAX = 100;
export const TRIAGE_MAX_GROUPS = 6;
export const TRIAGE_LABEL_MAX = 60;
export const TRIAGE_NOTE_MAX = 280;
export const TRIAGE_ID = /^tp-[0-9a-f]{32}$/;
export const OWNER_TURN_ONLY_TEXT = "I can only sort cards when you ask me in a new message in our chat.";
export const TRIAGE_WORDS = {
  message: (n: number) => `Your Chief suggested reviewing ${n} waiting ${n === 1 ? "card" : "cards"}.`,
  stopped: "Closed because you stopped the Chief. Ask again if you still want it.",
  applyFailed: "Some cards may already be approved. Check your Inbox.",
} as const;

/** 2.1: every fact the tool gate reads, as plain values so each clause is one unit row. `ownOwnStartBot` is the botId that
 *  `ownerOwnStartRuns` holds for the claim's generation. */
export interface TriageTurnFacts {
  ownOwnStartBot: string | undefined;
  chiefId: string;
  depth: number;
  fullAccessOrigin: string;
  unattended: boolean;
  routineActive: boolean;
  connectorGroup: boolean;
  appChild: boolean;
  notOwnerAudience: boolean;
  audienceIsOwner: boolean;
}
/** Both tools run only in a turn the owner started in a new message, whether or not No limits was ever turned on. */
export function triageTurnAllowed(f: TriageTurnFacts): boolean {
  return f.ownOwnStartBot === f.chiefId && f.depth === 0 && f.fullAccessOrigin === "owner" && !f.unattended && !f.routineActive
    && !f.connectorGroup && !f.appChild && !f.notOwnerAudience && f.audienceIsOwner;
}

export type TriageKind = BulkKind | "question";
export interface TriageRow { ref: string; botId: string; botName: string; kind: TriageKind; ageSeconds: number; batchable: boolean }
export interface TriageEntry { threadId: string; requestId: string; digest: string; botId: string }
export class TriageError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

/** A live card the enumeration found: the thread it is in and its row. */
export interface LiveCard { threadId: string; message: Message }
export interface ListDeps {
  now(): number;
  /** The bots the Chief may review, hidden and staged ones already left out, never the Chief itself. */
  reviewable(): Array<{ id: string; name: string }>;
  /** The same live-ask enumeration as pendingPermissionStatus: the bot's chat, its tasks, its active room thread. */
  liveCards(botId: string): LiveCard[];
  /** The owning bot (approve-all-thread storeDeps.botIdOf): `from.botId` in a room thread, else the thread's bot. */
  botIdOf(threadId: string, message: Message): string | undefined;
  /** Whether a room thread stores `from.botId` (a room row without it is omitted, 2.2b). */
  isRoom(threadId: string): boolean;
  eligibility(card: unknown, requestId: string): BulkVerdict;
  digest(threadId: string, requestId: string, card: never): string;
}

/** The opaque references a Chief holds: per Chief, at most 200, 10 minutes, this boot only. */
export class TriageRefs {
  private readonly refs = new Map<string, { chiefId: string; entry: TriageEntry; at: number }>();
  private readonly now: () => number;
  private readonly newId: () => string;
  constructor(now: () => number, newId: () => string = () => `tc-${randomBytes(16).toString("hex")}`) { this.now = now; this.newId = newId; }
  mint(chiefId: string, entry: TriageEntry): string {
    this.sweep();
    const mine = [...this.refs].filter(([, v]) => v.chiefId === chiefId);
    while (mine.length >= TRIAGE_MAX_REFS) { this.refs.delete(mine.shift()![0]); }
    const ref = this.newId();
    this.refs.set(ref, { chiefId, entry, at: this.now() });
    return ref;
  }
  resolve(chiefId: string, ref: unknown): TriageEntry | undefined {
    this.sweep();
    const hit = typeof ref === "string" ? this.refs.get(ref) : undefined;
    return hit && hit.chiefId === chiefId ? hit.entry : undefined;
  }
  private sweep(): void {
    const now = this.now();
    for (const [ref, v] of this.refs) if (now - v.at >= TRIAGE_REF_TTL_MS) this.refs.delete(ref);
  }
}

/** list_teammate_cards: up to 100 rows, no text of the card, no ids, no reason. */
export function listTeammateCards(deps: ListDeps, refs: TriageRefs, chiefId: string): { cards: TriageRow[] } {
  const now = deps.now();
  const seen = new Set<string>();
  const rows: TriageRow[] = [];
  for (const bot of deps.reviewable()) {
    for (const { threadId, message } of deps.liveCards(bot.id)) {
      const card = message.card;
      const requestId = card?.requestId;
      if (!card || typeof requestId !== "string" || !requestId) continue; // access requests and other non-card items
      if (card.answered || card.dismissed || card.expired) continue;
      const key = `${threadId}\u0000${requestId}`;
      if (seen.has(key)) continue; // a room thread is enumerated once per member with an active group turn
      seen.add(key);
      const owner = deps.isRoom(threadId) ? message.from?.botId : deps.botIdOf(threadId, message);
      const ownerBot = owner === undefined ? undefined : deps.reviewable().find((b) => b.id === owner);
      if (!ownerBot || ownerBot.id === chiefId) continue;
      const kind: TriageKind = card.questions !== undefined || typeof card.tool !== "string" ? "question" : bulkKindKey(card.tool);
      const digest = deps.digest(threadId, requestId, card as never);
      const ref = refs.mint(chiefId, { threadId, requestId, digest, botId: ownerBot.id });
      rows.push({ ref, botId: ownerBot.id, botName: ownerBot.name, kind, ageSeconds: Math.max(0, Math.floor((now - message.at) / 1000)), batchable: deps.eligibility(card, requestId).ok });
      if (rows.length >= TRIAGE_LIST_MAX) return { cards: rows };
    }
  }
  return { cards: rows };
}

export type TriageCloseReason = "applied" | "stale" | "expired" | "superseded" | "stopped" | "empty";
export interface TriageCounts { approved: number }
export interface TriageClosed { reason: TriageCloseReason; at: number; counts?: TriageCounts }
export interface Proposal {
  id: string; chiefId: string; generation: string; binding: string; issuedAt: number; threadId: string; messageId: string;
  groups: Array<{ label: string; n: number }>; note: string; entries: TriageEntry[];
  state: "issued" | "open"; counts: TriageCounts; applying: number; queued?: TriageCloseReason;
}
export interface ProposalHost {
  now(): number;
  /** The Chief's access-role binding now, or undefined when it is gone, hidden, staged or no longer a Chief. */
  chiefBinding(chiefId: string): string | undefined;
  /** Patches the proposal message's `triage.closed` (the one terminal write) and broadcasts. */
  patchClosed(proposal: Proposal, closed: TriageClosed): void;
}

/** One state machine per proposal; closeProposal is the only writer of CLOSED. */
export class TriageProposals {
  private readonly byId = new Map<string, Proposal>();
  readonly latest = new Map<string, string>();
  private readonly host: ProposalHost;
  private readonly newId: () => string;
  constructor(host: ProposalHost, newId: () => string = () => `tp-${randomBytes(16).toString("hex")}`) { this.host = host; this.newId = newId; }

  /** Issues a proposal for a Chief; any earlier one from the same Chief closes `superseded`. */
  mintId(): string { return this.newId(); }
  chiefBinding(chiefId: string): string | undefined { return this.host.chiefBinding(chiefId); }

  issue(input: Omit<Proposal, "issuedAt" | "state" | "counts" | "applying" | "queued">): Proposal {
    const old = this.latest.get(input.chiefId);
    const proposal: Proposal = { ...input, issuedAt: this.host.now(), state: "issued", counts: { approved: 0 }, applying: 0 };
    this.byId.set(proposal.id, proposal);
    this.latest.set(input.chiefId, proposal.id);
    if (old) this.closeProposal(old, "superseded");
    this.trim(proposal);
    return proposal;
  }

  private trim(keep?: Proposal): void {
    if (this.byId.size <= TRIAGE_MAX_PROPOSALS) return;
    // In-flight applies retain their proposal until they settle.
    for (const id of [...this.byId.keys()]) {
      if (this.byId.size <= TRIAGE_MAX_PROPOSALS) break;
      const victim = this.byId.get(id);
      if (victim && victim !== keep && victim.applying === 0) this.closeProposal(id, "expired");
    }
  }

  /** The proposal if it is still live; closes it (stale / expired / superseded) when the fence fails. Door independent. */
  fence(id: string): { ok: true; proposal: Proposal } | { ok: false; closed?: TriageCloseReason } {
    const proposal = this.byId.get(id);
    if (!proposal) return { ok: false };
    if (this.host.now() >= proposal.issuedAt + TRIAGE_TTL_MS) { this.closeProposal(id, "expired"); return { ok: false, closed: "expired" }; }
    if (this.latest.get(proposal.chiefId) !== id) { this.closeProposal(id, "superseded"); return { ok: false, closed: "superseded" }; }
    if (this.host.chiefBinding(proposal.chiefId) !== proposal.binding) { this.closeProposal(id, "stale"); return { ok: false, closed: "stale" }; }
    return { ok: true, proposal };
  }

  get(id: string): Proposal | undefined { return this.byId.get(id); }

  markOpen(id: string): void { const p = this.byId.get(id); if (p) p.state = "open"; }

  beginApply(id: string): void { const p = this.byId.get(id); if (p) p.applying += 1; }

  /** The apply loop produced results: add its counts, then decide once the last apply in flight is done. */
  settleAfterApply(id: string, approved: number, anyOpen: () => boolean): void {
    const p = this.byId.get(id);
    if (!p) return;
    p.counts = { approved: p.counts.approved + approved };
    p.applying = Math.max(0, p.applying - 1);
    if (p.applying > 0) return;
    if (!anyOpen()) { p.queued = undefined; this.finish(p, "applied"); }
    else if (p.queued) this.finish(p, p.queued);
    this.trim();
  }

  /** The apply threw before it produced results. */
  abortApply(id: string): void {
    const p = this.byId.get(id);
    if (!p) return;
    p.applying = Math.max(0, p.applying - 1);
    if (p.applying === 0) {
      this.finish(p, p.queued ?? "expired");
      this.trim();
    }
  }

  /** The one terminal path. Idempotent (first reason wins); deferred while an apply is in flight. */
  closeProposal(id: string, reason: TriageCloseReason): void {
    const p = this.byId.get(id);
    if (!p) return;
    if (p.applying > 0) { p.queued ??= reason; return; }
    this.finish(p, reason);
  }

  private finish(p: Proposal, reason: TriageCloseReason): void {
    if (this.byId.get(p.id) !== p) return;
    this.byId.delete(p.id);
    if (this.latest.get(p.chiefId) === p.id) this.latest.delete(p.chiefId);
    this.host.patchClosed(p, { reason, at: this.host.now(), ...(p.counts.approved > 0 ? { counts: { ...p.counts } } : {}) });
  }

  /** A CONFIRMED Stop of a run generation closes what that generation issued. */
  stopGeneration(generation: string): void {
    for (const p of [...this.byId.values()]) if (p.generation === generation) this.closeProposal(p.id, "stopped");
  }

  sweep(): void {
    const now = this.host.now();
    for (const p of [...this.byId.values()]) if (now >= p.issuedAt + TRIAGE_TTL_MS) this.closeProposal(p.id, "expired");
  }
}

/** propose_card_triage input, checked: at most 6 groups, every ref this Chief's, this boot's, under 10 minutes old. */
export function proposeCardTriage(
  proposals: TriageProposals, refs: TriageRefs, chiefId: string, input: { groups?: unknown; note?: unknown },
  at: { generation: string; threadId: string },
  post: (text: string, triage: { proposalId: string; proposed: number; groups: Array<{ label: string; n: number }>; note: string }) => string,
): { proposalId: string; proposed: number } {
  const groups = input.groups;
  const note = typeof input.note === "string" ? input.note.trim().slice(0, TRIAGE_NOTE_MAX) : "";
  if (!Array.isArray(groups) || groups.length < 1 || groups.length > TRIAGE_MAX_GROUPS) throw new TriageError(400, "bad_groups", "Send between 1 and 6 groups.");
  const entries: TriageEntry[] = [];
  const seen = new Set<string>();
  const shown: Array<{ label: string; n: number }> = [];
  let raw = 0;
  for (const group of groups) {
    const g = group && typeof group === "object" ? group as { label?: unknown; refs?: unknown } : {};
    if (typeof g.label !== "string" || !Array.isArray(g.refs)) throw new TriageError(400, "bad_groups", "Each group needs a label and refs.");
    // H59 (MAIN-RULING :23806 item 2): refs as sent, repeats counted, so a repeated ref cannot buy unbounded lookups
    if ((raw += g.refs.length) > TRIAGE_MAX_REFS) throw new TriageError(400, "bad_groups", `Name at most ${TRIAGE_MAX_REFS} cards.`);
    let n = 0;
    for (const ref of g.refs) {
      const entry = refs.resolve(chiefId, ref);
      if (!entry) throw new TriageError(400, "bad_ref", "One of those cards is no longer available. List the waiting cards again.");
      const key = `${entry.threadId}\u0000${entry.requestId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
      n += 1;
    }
    shown.push({ label: g.label.trim().slice(0, TRIAGE_LABEL_MAX), n });
  }
  if (entries.length < 1) throw new TriageError(400, "bad_ref", "Name at least one card.");
  const binding = proposals.chiefBinding(chiefId);
  if (binding === undefined) throw new TriageError(403, "not_chief", "Only your Chief can sort cards.");
  const id = proposals.mintId();
  const messageId = post(TRIAGE_WORDS.message(entries.length), { proposalId: id, proposed: entries.length, groups: shown, note });
  const proposal = proposals.issue({ id, chiefId, generation: at.generation, binding, threadId: at.threadId, messageId, groups: shown, note, entries });
  return { proposalId: proposal.id, proposed: proposal.entries.length };
}

export type TriageReasonKey = BulkReasonKey | "changed" | "out-of-scope";
export interface EntryDeps extends CardDeps {
  eligibility(card: unknown, requestId: string): BulkVerdict;
  digest(threadId: string, requestId: string, card: never): string;
  /** The owning bot of a stored row (approve-all-thread storeDeps.botIdOf). */
  botIdOf(threadId: string, row: Message): string | undefined;
  /** mayReviewAccessStatus(chief, bot) for the proposal's Chief; false when either is gone. */
  mayReview(chiefId: string, botId: string): boolean;
  botName(botId: string): string;
  /** The threads this caller's door may see (inboxAccessFor(...).threads). */
  visibleThreads: ReadonlySet<string>;
  /** The caller's sender context (index.ts transcriptViewer); undefined is the owner's desktop. */
  viewer?: string;
  now(): number;
}
const isOpen = (card: Message["card"] | undefined): boolean => Boolean(card && (card.answered === undefined || card.answered === null) && !card.dismissed && !card.expired);

/** One entry as the review sees it, in the fixed order of 4: scope, then resolve, then open, digest, eligibility. */
type Judged =
  | { at: "unknown" }
  | { at: "closed" }
  | { at: "hidden"; open: boolean }
  | { at: "own"; reasonKey: TriageReasonKey; row?: Message; card?: Message["card"] }
  | { at: "batch"; row: Message; card: NonNullable<Message["card"]> };
function judge(deps: EntryDeps, chiefId: string, entry: TriageEntry): Judged {
  const resolved = resolveCard(deps, entry.threadId, entry.requestId);
  // an entry in a thread this door cannot see is never named, whatever the index can say about it
  if (resolved.unknown) return deps.visibleThreads.has(entry.threadId) ? { at: "unknown" } : { at: "hidden", open: true };
  const card = resolved.row?.card;
  if (!resolved.row || !isOpen(card)) return { at: "closed" };
  if (!deps.visibleThreads.has(entry.threadId)) return { at: "hidden", open: true };
  // q1026-suitetimers: a card withheld from this reader's sender context (transcript-page.ts senderWithheld) is out of scope: no words, no batch
  if (senderWithheld(resolved.row, deps.viewer)) return { at: "own", reasonKey: "out-of-scope", row: resolved.row, card };
  if (!deps.mayReview(chiefId, entry.botId)) return { at: "own", reasonKey: "out-of-scope", row: resolved.row, card };
  const owner = deps.botIdOf(entry.threadId, resolved.row);
  if (owner !== entry.botId || owner === chiefId) return { at: "own", reasonKey: "out-of-scope", row: resolved.row, card };
  if (deps.digest(entry.threadId, entry.requestId, card as never) !== entry.digest) return { at: "own", reasonKey: "changed", row: resolved.row, card };
  const verdict = deps.eligibility(card, entry.requestId);
  if (!verdict.ok) return { at: "own", reasonKey: verdict.reasonKey, row: resolved.row, card };
  return { at: "batch", row: resolved.row, card: card! };
}

/** POST /api/inbox/approve-all/preview {triage}: the fence, then one batch of the entries the review may answer. */
export function buildTriagePreview(
  deps: EntryDeps, proposals: TriageProposals, batches: ApproveAllBatches, surface: { key: string; deviceId: string | null }, proposalId: string,
): { status: number; body: Record<string, unknown> } {
  const fenced = proposals.fence(proposalId);
  if (!fenced.ok) return { status: 410, body: { error: "This suggestion expired. Ask your Chief again.", code: "triage_expired" } };
  const { proposal } = fenced;
  const eligible: Array<Record<string, unknown> & BatchCard> = [];
  const excluded: Array<{ threadId: string; requestId: string; botId?: string; summary: string; reasonKey: TriageReasonKey }> = [];
  let anyOpen = false;
  let allClosed = true;
  let hiddenCount = 0;
  for (const entry of proposal.entries) {
    const j = judge(deps, proposal.chiefId, entry);
    // an index that cannot say is never read as closed: no batch, the proposal unchanged
    if (j.at === "unknown") return { status: 503, body: { error: "Murage is still getting this chat ready. Press Review again in a moment.", code: "preview_unavailable" } };
    if (j.at === "closed") continue;
    allClosed = false;
    anyOpen = true;
    const base = { threadId: entry.threadId, requestId: entry.requestId, botId: entry.botId };
    if (j.at === "hidden") { hiddenCount += 1; continue; } // counted, never named: no thread, request or bot id leaves for a thread this door cannot see
    if (j.at === "own") {
      excluded.push({ ...base, summary: j.reasonKey === "out-of-scope" ? "" : j.card?.summary ?? j.card?.subtitle ?? "", reasonKey: j.reasonKey });
      continue;
    }
    const card = j.card;
    eligible.push({
      ...base, messageId: j.row.id, kindLine: bulkKindKey(card.tool ?? ""),
      ...(typeof card.wants === "string" && card.wants ? { wants: card.wants } : {}),
      digest: entry.digest,
      card: { tool: card.tool, title: card.title, subtitle: card.subtitle, summary: card.summary, held: card.held,
        toolInputTruncated: card.toolInputTruncated, approvalScope: card.approvalScope, taskAllowKey: card.taskAllowKey },
    });
  }
  if (allClosed || !anyOpen) { proposals.closeProposal(proposalId, "empty"); return { status: 410, body: { error: "Nothing left to review.", code: "triage_empty" } }; }
  proposals.markOpen(proposalId);
  const batch = eligible.length ? batches.create(surface.key, surface.deviceId, eligible.map(({ threadId, requestId, digest }) => ({ threadId, requestId, digest })), `triage:${proposalId}`) : null;
  return { status: 200, body: { batchId: batch?.batchId ?? null, eligible, excluded, more: hiddenCount, triage: { proposalId }, ...(surface.deviceId ? { deviceId: surface.deviceId } : {}) } };
}

/** GET /api/triage/<id>: server-derived rows filtered by the caller's door. Never closes for any reason but the fence. */
export function triageView(deps: EntryDeps, proposals: TriageProposals, proposalId: string): { status: number; body: Record<string, unknown> } {
  const fenced = proposals.fence(proposalId);
  if (!fenced.ok) return { status: 410, body: { error: "This suggestion expired. Ask your Chief again.", code: "triage_expired" } };
  const { proposal } = fenced;
  const now = deps.now();
  const rows: Array<{ botId: string; botName: string; kind: TriageKind; ageSeconds: number; state: "batch" | "own" }> = [];
  let batchable = 0;
  let own = 0;
  let more = 0;
  for (const entry of proposal.entries) {
    const j = judge(deps, proposal.chiefId, entry);
    if (j.at === "closed") continue;
    if (j.at === "hidden") { more += 1; continue; }
    if (j.at === "unknown") { own += 1; rows.push({ botId: entry.botId, botName: deps.botName(entry.botId), kind: "question", ageSeconds: 0, state: "own" }); continue; }
    const row = j.row!;
    // q1026-suitetimers: a card withheld from this reader (transcript-page.ts senderWithheld) is counted, never named, as for a hidden thread
    if (senderWithheld(row, deps.viewer)) { more += 1; continue; }
    const card = row.card!;
    const kind: TriageKind = card.questions !== undefined || typeof card.tool !== "string" ? "question" : bulkKindKey(card.tool);
    const state = j.at === "batch" ? "batch" : "own";
    if (state === "batch") batchable += 1; else own += 1;
    rows.push({ botId: entry.botId, botName: deps.botName(entry.botId), kind, ageSeconds: Math.max(0, Math.floor((now - row.at) / 1000)), state });
  }
  return { status: 200, body: { proposalId, proposed: proposal.entries.length, groups: proposal.groups, note: proposal.note, state: proposal.state, approved: proposal.counts.approved, batchable, own, more, rows } };
}

/** The real dependencies over a Store (the tests and server/index.ts both build them here). */
export type TriageStore = ThreadStore & Pick<Store, "bot" | "bots" | "groupByThread">;
/** A Chief the proposal may name: a workspace Chief or a section Chief, not hidden, not staged. */
export function triageChief(store: Pick<Store, "bot">, botId: string, isChief: (bot: BotRecord) => boolean): BotRecord | undefined {
  const bot = store.bot(botId);
  return bot && (isChief(bot) || bot.chiefOfStaff) && bot.hidden !== true && !inertBot(bot) ? bot : undefined;
}
export const triageChiefBinding = (store: Pick<Store, "bot">, isChief: (bot: BotRecord) => boolean) => (botId: string): string | undefined => {
  const chief = triageChief(store, botId, isChief);
  return chief ? accessRoleBinding(chief) : undefined;
};
const reviewableBy = (store: TriageStore, chief: BotRecord) => store.bots.filter((bot) => bot.id !== chief.id && bot.hidden !== true && !inertBot(bot) && mayReviewAccessStatus(chief, bot));
export function triageListDeps(store: TriageStore, chief: BotRecord, liveCards: (bot: BotRecord) => LiveCard[], now: () => number = Date.now): ListDeps {
  const base = storeDeps(store);
  return {
    now, liveCards: (botId) => { const bot = store.bot(botId); return bot ? liveCards(bot) : []; },
    reviewable: () => reviewableBy(store, chief).map((bot) => ({ id: bot.id, name: bot.name })),
    botIdOf: base.botIdOf, isRoom: (threadId) => Boolean(store.groupByThread(threadId)),
    eligibility: bulkEligibility, digest: approvalDigestSync as ListDeps["digest"],
  };
}
export function triageEntryDeps(store: TriageStore, visibleThreads: ReadonlySet<string>, isChief: (bot: BotRecord) => boolean, now: () => number = Date.now): EntryDeps {
  const base = storeDeps(store);
  return {
    sweepRows: base.sweepRows, lookupOne: base.lookupOne, scan: base.scan, eligibility: bulkEligibility, digest: approvalDigestSync as EntryDeps["digest"],
    botIdOf: base.botIdOf, botName: (botId) => store.bot(botId)?.name ?? "Bot", visibleThreads, now,
    mayReview: (chiefId, botId) => {
      const chief = triageChief(store, chiefId, isChief);
      const bot = store.bot(botId);
      return Boolean(chief && bot && bot.hidden !== true && !inertBot(bot) && mayReviewAccessStatus(chief, bot));
    },
  };
}
/** Whether any snapshot entry is still waiting (an index that cannot say counts as waiting). */
export function anyEntryOpen(deps: CardDeps, proposal: Pick<Proposal, "entries">): boolean {
  return proposal.entries.some((entry) => {
    const r = resolveCard(deps, entry.threadId, entry.requestId);
    return r.unknown === true || (r.row !== undefined && isOpen(r.row.card));
  });
}
