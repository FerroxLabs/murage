// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// LIBRARY-PROPOSE-1023 (GitHub #40): a bot proposes one Library template, the
// owner's tap adds it. Durable files under library-proposals/ carry every
// decision: <revision>.json (pinned bytes), <requestId>.request.json,
// .tap.json (owner tap receipt), .journal.json (the one claim to import) and
// .outcome.json (write-once terminal). The queue state stays the queue's own.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from './atomic.ts';
import { ProducerApprovalQueue, producerBase, type ServiceAuthority } from './narrow-denials.ts';
import type { ApprovalAnswer, PendingQueueApproval } from './decision/index.ts';
import { redactSecretsInText } from './redact.ts';
import { canonicalJson } from './package-signature.ts';
import { RETIRED_LIBRARY_TEAM } from './team-library.ts';
import type { LibraryFacts } from '../shared/library-add.ts';
import type { JsonValue } from './schema.ts';

export const EMPTY_GUARD_DIGEST = '';
export type LibraryOutcome = 'added' | 'declined' | 'changed' | 'failed' | 'withdrawn';
export type LibraryReason = 'pinned-mismatch' | 'guard-blocked' | 'import-error' | 'restart-partial' | 'restart-no-limits'
  | 'deleted' | 'stopped' | 'unverifiable' | 'unconfirmed' | 'not-delivered' | 'no-longer-available';
export type { LibraryFacts } from '../shared/library-add.ts';
export interface ResolvedLibraryPackage { slug: string; doc: unknown; provenance: 'shipped' | 'downloaded'; official: boolean }
export interface GuardResult { blocked: boolean; summary?: string; findingIds: string[]; warnings?: string[] }
export interface ImportResult { botIds: string[]; groupIds: string[]; routineIds: string[]; team: string }
export interface ProposalToken { generation: string; threadId: string; botId: string }
export type FaultPoint = 'before-claim' | 'journal-write' | 'outcome-write' | 'after-journal' | 'after-complete' | 'before-outcome';

/**
 * The one rollback rule, shared by the import route's catch, the live Library rollback and the sweep: routines, then
 * the given rooms, then bots. A room, or a bot's routine, whose delete fails is kept with its members and named, never
 * removed under it (no "Nothing was added", no orphan routine), and one failed write never ends the rest. Returns the
 * names of what it had to keep.
 */
export async function rollbackCreated(store: LibraryProposalDeps['store'], botIds: readonly string[], groupIds: readonly string[]): Promise<string[]> {
  const kept: string[] = [];
  const keptMembers = new Set<string>();
  // Asked before anything goes: a bot or room whose deletion is refused whole (memory set aside at this start) keeps its routines too.
  for (const id of groupIds) try { store.assertGroupDeletable?.(id); } catch { for (const member of store.groupMemberIds(id)) keptMembers.add(member); }
  for (const id of botIds) {
    if (keptMembers.has(id)) continue;
    try { store.assertBotDeletable?.(id); for (const routineId of store.routineIdsForBots([id])) store.removeRoutine(routineId); }
    catch { keptMembers.add(id); }
  }
  for (const id of groupIds) {
    try { store.deleteGroup(id); }
    catch { const members = store.groupMemberIds(id); if (members.length) { kept.push(store.groupName(id)); for (const member of members) keptMembers.add(member); } }
  }
  for (const id of botIds) {
    if (!store.botExists(id)) continue;
    if (keptMembers.has(id)) { kept.push(store.botName(id)); continue; }
    const name = store.botName(id);
    if (!(await store.removeBot(id).catch(() => false)) || store.botExists(id)) kept.push(name);
  }
  return kept;
}

export interface LibraryProposalDeps<Token extends ProposalToken = ProposalToken> {
  dir: string;
  queueFile?: string;
  resolve(slug: string): Promise<ResolvedLibraryPackage | 'not_found' | 'unreachable'>;
  scan(doc: unknown): Promise<GuardResult>;
  factsOf(doc: unknown): LibraryFacts;
  importAdd(doc: JsonValue, options: { acknowledgeWarnings: boolean; requestId: string; outside?: boolean; beforeCreate: (botId: string) => void }): Promise<ImportResult>;
  /** Journal cleanup ports: the same store operations the import route's catch uses. */
  store: {
    botExists(id: string): boolean; botName(id: string): string;
    /** Releases Cloud state when on a Cloud home, then deletes. False = release refused, bot kept. */
    removeBot(id: string): Promise<boolean>;
    routineIdsForBots(ids: readonly string[]): string[]; removeRoutine(id: string): void;
    /** Groups with at least one member whose members are all in ids. */
    groupIdsWithin(ids: readonly string[]): string[]; deleteGroup(id: string): void;
    /** A room the cleanup could not delete is named on the card and its members are kept with it. */
    groupName(id: string): string; groupMemberIds(id: string): string[];
    /** Throws when the deletion would be refused whole; changes nothing. */
    assertBotDeletable?(id: string): void; assertGroupDeletable?(id: string): void;
  };
  ownerAudience(token: Token): boolean;
  noLimits(token: Token): boolean;
  /** The turn's own authority (No limits path). */
  turnAuthority(token: Token): Promise<ServiceAuthority>;
  /** A fresh Ask-pinned `library-offer:` authority for the card path. */
  askAuthority<T>(token: Token, run: (authority: ServiceAuthority) => Promise<T>): Promise<T>;
  /** Stamp the card (or create/stamp the No limits record row). Never throws for a gone thread. */
  stamp(request: StoredRequest, line: string, terminal: boolean): void;
  /** Whether the approval record behind a queue item reads `cancelled` (a Stop/retire) rather than a recovery conflict. */
  approvalCancelled(approvalId: string): boolean;
  approvalOpen?(approvalId: string): boolean;
  releaseProof?(item: PendingQueueApproval): Promise<void>;
  markOutside?(threadId: string, downloaded: boolean): { read: boolean; note?: string };
  fault?(point: FaultPoint, requestId: string): void | Promise<void>;
}
export interface StoredRequest { requestId: string; threadId: string; botId: string; slug: string; revision: string; guardDigest: string; guardIds: string[]; name: string; via: 'card' | 'noLimits'; facts: LibraryFacts; outside?: boolean }
interface Journal { requestId: string; via: 'card' | 'noLimits'; slug: string; revision: string; guardDigest: string; startedAt: number; createdBotIds: string[]; phase: 'claimed' | 'complete'; groupIds?: string[]; routineIds?: string[]; team?: string }
interface OutcomeRecord { requestId: string; outcome: LibraryOutcome; reason?: LibraryReason; kept?: string[]; botIds?: string[]; team?: string; request: StoredRequest; at: number }
interface TapReceipt { requestId: string; epoch: string; behavior: 'allow' | 'deny'; at: number }

export const LIBRARY_REFUSALS = Object.freeze({
  audience: 'Suggest it to the owner in chat; they can add it from the Library.',
  perTurn: 'One Library suggestion per turn. End the turn and wait for the owner.',
  unreachable: "That template can't be reached right now; try again when you're online.",
  cap: 'Ask the owner about the waiting suggestions first.',
  noLimits: 'Under No limits I can only add official, signed Murage templates with no Skill Guard warnings. Suggest it to the owner; they can add it from the Library.',
  noCard: "Couldn't show the owner a card; suggest it in chat.",
});
const REASON_TEXT: Record<LibraryReason, string> = {
  'pinned-mismatch': "the saved copy didn't match", 'guard-blocked': 'Skill Guard now blocks it', 'import-error': 'adding it failed',
  'restart-partial': 'Murage restarted while adding it; what was partly added was removed', 'restart-no-limits': 'Murage restarted before adding it',
  deleted: 'the conversation was deleted', stopped: 'the conversation was stopped or changed before you answered',
  unverifiable: "Murage couldn't confirm this suggestion after a restart", unconfirmed: 'Murage can only add it when you tap Add yourself',
  'not-delivered': "your answer couldn't be saved",
  'no-longer-available': 'that Library template is no longer available',
};
/** Terminal card line from fixed reason codes only, never free text. */
export function libraryOutcomeLine(record: Pick<OutcomeRecord, 'outcome' | 'reason' | 'kept' | 'botIds' | 'team'>): string {
  switch (record.outcome) {
    case 'added': return `Added: ${record.botIds?.length ?? 0} new bots in ${record.team ?? 'the new team'}`;
    case 'declined': return 'Declined.';
    case 'changed': return 'Changed since it was suggested. Nothing was added; open it in the Library to see the current version.';
    case 'withdrawn': return `Withdrawn: ${REASON_TEXT[record.reason ?? 'stopped']}. Nothing was added; you can add it from the Library.`;
    case 'failed': return record.kept?.length
      ? `Not added: ${REASON_TEXT[record.reason ?? 'import-error']}. ${record.kept.join(', ')} could not be removed; delete it from Bots.`
      : `Not added: ${REASON_TEXT[record.reason ?? 'import-error']}. Nothing was added.`;
  }
}
const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
export function libraryRevision(doc: unknown): string { return sha256(canonicalJson(doc)); }
export function guardDigest(ids: readonly string[]): string { return ids.length ? sha256([...new Set(ids)].sort().join('\n')) : EMPTY_GUARD_DIGEST; }
const SAFE_ID = /^[A-Za-z0-9-]{1,80}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export type ProposeResult =
  | { ok: true; kind: 'card'; ref: string; requestId: string; text: string; deduped?: boolean }
  | { ok: true; kind: 'added' | 'not-added'; requestId: string; text: string }
  | { ok: false; code: 'refused' | 'not_found' | 'changed_since' | 'unreachable' | 'guard_blocked'; text: string; revision?: string };

export class LibraryProposalService<Token extends ProposalToken = ProposalToken> {
  readonly queue: ProducerApprovalQueue;
  private readonly deps: LibraryProposalDeps<Token>;
  private readonly applying = new Map<string, Promise<void>>();
  private readonly proposing = new Map<string, StoredRequest>();
  private readonly turns = new Set<string>();
  constructor(deps: LibraryProposalDeps<Token>) {
    this.deps = deps;
    const accept = (item: PendingQueueApproval, answer: ApprovalAnswer) => this.libraryAccept(item, answer);
    // One accept, live and recovered: the constructor recoveredAccept is the same function.
    this.queue = new ProducerApprovalQueue('library', deps.queueFile, accept);
  }
  readonly libraryAcceptFn = (item: PendingQueueApproval, answer: ApprovalAnswer) => this.libraryAccept(item, answer);
  endTurn(generation: string): void { this.turns.delete(generation); }

  // ---- files -------------------------------------------------------------
  private path(name: string) { return join(this.deps.dir, name); }
  private read<T>(name: string): T | undefined { try { return JSON.parse(readFileSync(this.path(name), 'utf8')) as T; } catch { return undefined; } }
  private write(name: string, value: unknown) { writeFileAtomic(this.path(name), JSON.stringify(value), { mode: 0o600, syncDir: true }); }
  private unlink(name: string) { try { unlinkSync(this.path(name)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; } }
  request(requestId: string) { return this.read<StoredRequest>(`${requestId}.request.json`); }
  journal(requestId: string) { return this.read<Journal>(`${requestId}.journal.json`); }
  outcome(requestId: string) { return this.read<OutcomeRecord>(`${requestId}.outcome.json`); }
  tap(requestId: string, behavior: 'allow' | 'deny' = 'allow') { return this.read<TapReceipt>(this.tapFile(requestId, behavior)); }
  private tapFile(requestId: string, behavior: 'allow' | 'deny') { return behavior === 'allow' ? `${requestId}.tap.json` : `${requestId}.deny-tap.json`; }
  private writeJournal(journal: Journal) { this.write(`${journal.requestId}.journal.json`, journal); }
  private requestIdOf(item: PendingQueueApproval): string {
    const id = (item.call.approval?.action as { libraryAdd?: { id?: unknown } } | undefined)?.libraryAdd?.id;
    if (typeof id !== 'string' || !SAFE_ID.test(id)) throw new Error('library-request-invalid');
    return id;
  }
  private openCards(): Array<{ item: PendingQueueApproval; request: StoredRequest }> {
    return this.queuedCards().filter(({ item, request }) => this.queue.entryState(item.ref)?.state === 'waiting' && !this.outcome(request.requestId));
  }
  private queuedCards(): Array<{ item: PendingQueueApproval; request: StoredRequest }> {
    return this.queue.pendingApprovals().flatMap(item => { try { const request = this.request(this.requestIdOf(item)); return request ? [{ item, request }] : []; } catch { return []; } });
  }

  // ---- propose ------------------------------------------------------------
  async propose(token: Token, input: { slug: string; revision: string | null; reason?: string }): Promise<ProposeResult> {
    if (!this.deps.ownerAudience(token)) return { ok: false, code: 'refused', text: LIBRARY_REFUSALS.audience };
    if (this.turns.has(token.generation)) return { ok: false, code: 'refused', text: LIBRARY_REFUSALS.perTurn };
    const resolved = await this.deps.resolve(input.slug);
    if (resolved === 'not_found') return { ok: false, code: 'not_found', text: `No Library template named "${input.slug}".` };
    if (resolved === 'unreachable') return { ok: false, code: 'unreachable', text: LIBRARY_REFUSALS.unreachable };
    const revision = libraryRevision(resolved.doc);
    if (revision !== input.revision) return { ok: false, code: 'changed_since', revision, text: `That template changed since you searched. Current revision: ${revision}. Search again before suggesting it.` };
    const guard = await this.deps.scan(resolved.doc);
    if (guard.blocked) return { ok: false, code: 'guard_blocked', text: `Skill Guard blocks this template: ${guard.summary ?? 'blocked'}` };
    if (!this.deps.ownerAudience(token)) return { ok: false, code: 'refused', text: LIBRARY_REFUSALS.audience };
    if (this.turns.has(token.generation)) return { ok: false, code: 'refused', text: LIBRARY_REFUSALS.perTurn };
    const digest = guardDigest(guard.findingIds);
    const dup = this.openCards().find(({ request }) => request.threadId === token.threadId && request.slug === input.slug && request.revision === revision);
    if (dup) return { ok: true, kind: 'card', ref: dup.item.ref, requestId: dup.request.requestId, deduped: true, text: this.shownText(dup.request.name) };
    const reserved = [...this.proposing.values()].filter(request => request.via === 'card' && request.botId === token.botId && !this.queue.entryState(request.requestId)).length;
    if (reserved + this.openCards().filter(({ request }) => request.botId === token.botId).length >= 3) return { ok: false, code: 'refused', text: LIBRARY_REFUSALS.cap };
    const nl = this.deps.noLimits(token);
    const autoOk = resolved.provenance === 'shipped' && resolved.official === true && digest === EMPTY_GUARD_DIGEST;
    if (nl && !autoOk) return { ok: false, code: 'refused', text: LIBRARY_REFUSALS.noLimits };
    this.turns.add(token.generation);
    const facts = this.deps.factsOf(resolved.doc);
    const requestId = randomUUID();
    const outside = this.deps.markOutside?.(token.threadId, resolved.provenance === 'downloaded');
    const request: StoredRequest = { requestId, threadId: token.threadId, botId: token.botId, slug: input.slug, revision, guardDigest: digest, guardIds: [...new Set(guard.findingIds)].sort(), name: facts.name, via: nl ? 'noLimits' : 'card', facts, ...(outside?.read ? { outside: true } : {}) };
    const reason = input.reason ? redactSecretsInText(String(input.reason)).slice(0, 140) : '';
    const detail = [outside?.read && outside.note ? outside.note : '', reason ? `${this.deps.store.botName(token.botId)} says: "${reason}"` : ''].filter(Boolean).join('\n');
    const open = (authority: ServiceAuthority) => this.queue.open({
      authority, ref: requestId, tool: 'propose_library_add', input: { slug: input.slug, revision, guardDigest: digest },
      action: { requestId, tool: 'propose_library_add', options: ['Add', 'Not now'], libraryAdd: { id: requestId, slug: input.slug, revision, guardDigest: digest, facts } },
      view: { title: `${this.deps.store.botName(token.botId)} suggests adding "${facts.name}" from the Library`,
        subtitle: [factsLine(facts, resolved), ...(guard.warnings ?? [])].join('\n'), ...(detail ? { detail } : {}) },
      base: producerBase(true),
    });
    this.proposing.set(requestId, request);
    try {
      mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
      // Add uses these bytes even if the Library changes after the card opens.
      writeFileAtomic(this.path(`${revision}.json`), canonicalJson(resolved.doc), { mode: 0o600, syncDir: true });
      this.write(`${requestId}.request.json`, request);
      if (nl) {
        const approval = open(await this.deps.turnAuthority(token));
        const executed = await this.queue.execute(approval, async () => { await this.libraryApply(requestId); return this.outcome(requestId); });
        if (executed.kind === 'executed') {
          const done = executed.value;
          return { ok: true, kind: done?.outcome === 'added' ? 'added' : 'not-added', requestId, text: done ? libraryOutcomeLine(done) : LIBRARY_REFUSALS.noCard };
        }
        // A No limits open that did not run never shows a card.
        return { ok: false, code: 'refused', text: executed.kind === 'refuse' ? executed.message : LIBRARY_REFUSALS.noCard };
      }
      return await this.deps.askAuthority(token, async authority => {
        const approval = open(authority);
        // The card path's execute never imports.
        const executed = await this.queue.execute(approval, async () => LIBRARY_REFUSALS.noCard);
        if (executed.kind !== 'card') return { ok: false, code: 'refused', text: LIBRARY_REFUSALS.noCard };
        const item = await this.queue.present(approval, executed.ref, this.libraryAcceptFn);
        return { ok: true, kind: 'card', ref: item.ref, requestId, text: this.shownText(facts.name) };
      });
    } catch (error) {
      const item = this.queue.pendingApproval(requestId);
      if (item) await this.queue.cancel(item, 'unverifiable');
      throw error;
    } finally {
      this.proposing.delete(requestId);
      if (!this.queue.pendingApproval(requestId) && !this.journal(requestId) && !this.outcome(requestId)) this.discardRequest(request);
    }
  }
  private shownText(name: string) { return `Shown the owner an Add card for ${name}. End the turn. Do not say it was added until the owner confirms.`; }
  private discardRequest(request: StoredRequest) {
    this.unlink(`${request.requestId}.request.json`);
    if (!this.revisionInUse(request.revision, request.requestId)) this.unlink(`${request.revision}.json`);
  }
  private revisionInUse(revision: string, except: string): boolean {
    return [...this.proposing.values()].some(request => request.requestId !== except && request.revision === revision && !this.outcome(request.requestId))
      || this.queuedCards().some(({ request }) => request.requestId !== except && request.revision === revision && !this.outcome(request.requestId))
      || this.listFiles('.journal.json').some(id => id !== except && this.journal(id)?.revision === revision && !this.outcome(id));
  }
  private listFiles(suffix: string): string[] {
    try { return readdirSync(this.deps.dir).filter(name => name.endsWith(suffix)).map(name => name.slice(0, -suffix.length)).filter(id => SAFE_ID.test(id)); } catch { return []; }
  }

  // ---- owner tap receipt ---------------------------------------------------
  /** Called only by owner-answer HTTP handlers, after their owner-surface checks, before the answer. */
  noteOwnerTap(item: PendingQueueApproval | undefined, behavior: 'allow' | 'deny'): void {
    if (!item || item.kind !== 'library') return;
    const requestId = this.requestIdOf(item);
    this.write(this.tapFile(requestId, behavior), { requestId, epoch: item.epoch, behavior, at: Date.now() } satisfies TapReceipt);
  }
  clearRefusedTap(item: PendingQueueApproval | undefined, behavior: 'allow' | 'deny'): void {
    if (item && this.queue.entryState(item.ref)?.state === 'waiting') this.unlink(this.tapFile(this.requestIdOf(item), behavior));
  }
  canRedeliver(item: PendingQueueApproval): boolean {
    const entry = this.queue.entryState(item.ref);
    const behavior = entry?.answer?.behavior;
    return (entry?.state === 'pending' || entry?.state === 'failed') && Boolean(entry.answerId)
      && (behavior === 'allow' || behavior === 'deny')
      && this.tap(this.requestIdOf(item), behavior)?.epoch === item.epoch;
  }
  afterAnswer(item: PendingQueueApproval): void {
    const requestId = this.requestIdOf(item);
    const outcome = this.outcome(requestId);
    if (outcome) this.restamp(outcome);
    else {
      const request = this.request(requestId);
      if (request && this.journal(requestId)) this.deps.stamp(request, `Adding "${request.name}"…`, false);
    }
  }

  // ---- accept (live and recovered) -----------------------------------------
  async libraryAccept(item: PendingQueueApproval, answer: ApprovalAnswer): Promise<void> {
    const requestId = this.requestIdOf(item);
    const done = this.outcome(requestId);
    if (done) { this.restamp(done); return; }
    const journal = this.journal(requestId);
    if (answer.behavior !== 'allow') {
      if (journal) return; // an apply holds the claim; it or the sweep settles
      const state = this.queue.entryState(item.ref);
      if (state?.state === 'pending' && state.answered) return void this.settle(requestId, 'declined');
      return void this.settle(requestId, 'withdrawn', this.deps.approvalCancelled(item.approvalId) ? 'stopped' : 'unverifiable');
    }
    if (journal) return;
    const tap = this.tap(requestId);
    if (!tap || tap.behavior !== 'allow' || tap.epoch !== item.epoch) return void this.settle(requestId, 'withdrawn', 'unconfirmed');
    await this.deps.fault?.('before-claim', requestId);
    try { this.claim(requestId, 'card'); }
    catch (error) {
      // A live claim failure ends Not added; only a failed outcome write throws (the sweep decides from the tap).
      this.settle(requestId, 'failed', 'import-error');
      void error; return;
    }
    void this.libraryApply(requestId).catch(error => console.error('[library] apply failed', error));
  }
  private claim(requestId: string, via: 'card' | 'noLimits') {
    const request = this.request(requestId);
    if (!request) throw new Error('library-request-missing');
    this.deps.fault?.('journal-write', requestId);
    this.writeJournal({ requestId, via, slug: request.slug, revision: request.revision, guardDigest: request.guardDigest, startedAt: Date.now(), createdBotIds: [], phase: 'claimed' });
  }

  // ---- apply ----------------------------------------------------------------
  libraryApply(requestId: string): Promise<void> {
    const running = this.applying.get(requestId);
    if (running) return running;
    const run = this.applyOnce(requestId).finally(() => this.applying.delete(requestId));
    this.applying.set(requestId, run);
    return run;
  }
  idle(requestId: string): Promise<void> { return this.applying.get(requestId) ?? Promise.resolve(); }
  private async applyOnce(requestId: string): Promise<void> {
    if (this.outcome(requestId)) return;
    const request = this.request(requestId);
    if (!request) return;
    if (request.slug === RETIRED_LIBRARY_TEAM) return void this.settle(requestId, 'failed', 'no-longer-available');
    if (!this.journal(requestId)) {
      if (request.via !== 'noLimits') return; // card path claims only in libraryAccept / sweep
      this.claim(requestId, 'noLimits'); // journal first, then the record row
    }
    try { this.deps.stamp(request, `Adding "${request.name}"…`, false); } catch (error) { console.error('[library] adding stamp failed', error); }
    await this.deps.fault?.('after-journal', requestId);
    let doc: JsonValue;
    try {
      const text = readFileSync(this.path(`${request.revision}.json`), 'utf8');
      doc = JSON.parse(text);
      if (sha256(canonicalJson(doc)) !== request.revision) throw new Error('mismatch');
    } catch { return void this.settleCleaned(requestId, 'failed', 'pinned-mismatch'); }
    const guard = await this.deps.scan(doc);
    if (guard.blocked) return void this.settleCleaned(requestId, 'failed', 'guard-blocked');
    if (guardDigest(request.guardIds) !== request.guardDigest || guard.findingIds.some(id => !request.guardIds.includes(id))) return void this.settleCleaned(requestId, 'changed');
    let result: ImportResult;
    try {
      result = await this.deps.importAdd(doc, { acknowledgeWarnings: request.guardDigest !== EMPTY_GUARD_DIGEST, requestId, outside: request.outside, beforeCreate: botId => this.journalAppend(requestId, botId) });
    } catch {
      const kept = await this.cleanup(requestId);
      return void this.settle(requestId, 'failed', 'import-error', kept);
    }
    const journal = this.journal(requestId)!;
    this.writeJournal({ ...journal, phase: 'complete', groupIds: result.groupIds, routineIds: result.routineIds, team: result.team });
    await this.deps.fault?.('after-complete', requestId);
    this.settle(requestId, 'added', undefined, undefined, { botIds: result.botIds, team: result.team });
  }
  private journalAppend(requestId: string, botId: string) {
    const journal = this.journal(requestId);
    if (!journal) throw new Error('library-journal-missing');
    this.writeJournal({ ...journal, createdBotIds: [...journal.createdBotIds, botId] });
  }
  private async settleCleaned(requestId: string, outcome: LibraryOutcome, reason?: LibraryReason) {
    const kept = await this.cleanup(requestId);
    this.settle(requestId, outcome, reason, kept);
  }
  /** One cleanup for live rollback and the sweep: routines, then non-empty all-journaled groups, then bots. */
  private async cleanup(requestId: string): Promise<string[]> {
    const journal = this.journal(requestId);
    if (!journal || journal.phase === 'complete') return [];
    const ids = journal.createdBotIds;
    if (!ids.length) return [];
    return rollbackCreated(this.deps.store, ids, this.deps.store.groupIdsWithin(ids));
  }

  // ---- the one terminal path ---------------------------------------------------
  settle(requestId: string, outcome: LibraryOutcome, reason?: LibraryReason, kept?: string[], added?: { botIds: string[]; team: string }): OutcomeRecord | undefined {
    const prior = this.outcome(requestId);
    if (prior) { this.restamp(prior); return prior; }
    const request = this.request(requestId);
    if (!request) return undefined;
    this.deps.fault?.('outcome-write', requestId);
    const record: OutcomeRecord = { requestId, outcome, ...(reason ? { reason } : {}), ...(kept?.length ? { kept } : {}), ...(added ?? {}), request, at: Date.now() };
    this.write(`${requestId}.outcome.json`, record);
    this.restamp(record);
    return record;
  }
  private restamp(record: OutcomeRecord) {
    try { this.deps.stamp(record.request, libraryOutcomeLine(record), true); } catch (error) { console.error('[library] stamp failed', error); }
    try {
      this.unlink(`${record.requestId}.journal.json`);
      this.unlink(`${record.requestId}.tap.json`);
      this.unlink(`${record.requestId}.deny-tap.json`);
      this.unlink(`${record.requestId}.request.json`);
      if (!this.revisionInUse(record.request.revision, record.requestId)) this.unlink(`${record.request.revision}.json`);
    } catch (error) { console.error('[library] settlement cleanup failed', error); }
  }
  /** Thread delete route: settle WITHDRAWN deleted before the core cancel's deny arrives. */
  settleForThread(threadId: string, reason: 'deleted'): void {
    for (const { request } of this.openCards()) if (request.threadId === threadId && !this.journal(request.requestId)) this.settle(request.requestId, 'withdrawn', reason);
  }

  // ---- startup sweep (runs in a finally after the decision core's recover) ------
  async startup(recover: () => Promise<void>): Promise<void> {
    try {
      for (const { item, request } of this.openCards()) {
        if (this.deps.approvalOpen?.(item.approvalId)) {
          this.unlink(this.tapFile(request.requestId, 'allow'));
          this.unlink(this.tapFile(request.requestId, 'deny'));
        }
      }
      await recover();
    } finally { await this.sweep(); }
  }
  async sweep(): Promise<void> {
    for (const requestId of this.listFiles('.journal.json')) {
      if (this.outcome(requestId)) { this.restamp(this.outcome(requestId)!); continue; }
      if (this.applying.has(requestId)) continue;
      const journal = this.journal(requestId)!;
      if (journal.phase === 'complete') {
        const ids = journal.createdBotIds.filter(id => this.deps.store.botExists(id));
        this.settle(requestId, 'added', undefined, undefined, { botIds: ids, team: journal.team ?? this.request(requestId)?.name ?? '' });
      } else if (!journal.createdBotIds.length && journal.via === 'card') await this.libraryApply(requestId);
      else if (!journal.createdBotIds.length) this.settle(requestId, 'failed', 'restart-no-limits');
      else { const kept = await this.cleanup(requestId); this.settle(requestId, 'failed', 'restart-partial', kept); }
    }
    for (const requestId of new Set([...this.listFiles('.tap.json'), ...this.listFiles('.deny-tap.json')])) {
      if (this.outcome(requestId) || this.journal(requestId)) continue;
      const state = this.queue.entryState(requestId);
      if (state?.answer && state.answerId && this.canRedeliver(state.item)) {
        // The queue holds the owner's answer: redeliver it through respond so the entry finalises (Fable M2 / Opus M1).
        await this.queue.respond(state.item, state.answer, { answerId: state.answerId } as Parameters<ProducerApprovalQueue['respond']>[2]);
        await this.idle(requestId);
      } else if ((state?.state === 'accepted' || state?.state === 'cancelled') &&
        (this.tap(requestId, 'allow')?.epoch === state.item.epoch || this.tap(requestId, 'deny')?.epoch === state.item.epoch)) {
        this.settle(requestId, 'failed', 'not-delivered');
      } else {
        this.unlink(this.tapFile(requestId, 'allow'));
        this.unlink(this.tapFile(requestId, 'deny'));
      }
    }
    for (const requestId of this.listFiles('.outcome.json')) {
      this.restamp(this.outcome(requestId)!);
      const entry = this.queue.entryState(requestId);
      if (entry?.state === 'accepted' || entry?.state === 'cancelled') {
        await this.deps.releaseProof?.(entry.item).catch(error => console.error('[library] proof cleanup failed', error));
      }
    }
    // Orphans: request files and pinned copies no open card or unfinished journal references.
    const open = new Set(this.queuedCards().map(({ request }) => request.requestId));
    for (const requestId of this.listFiles('.request.json')) if (!open.has(requestId) && !this.journal(requestId) && !this.applying.has(requestId)) this.unlink(`${requestId}.request.json`);
    for (const revision of this.listFiles('.json')) {
      if (HEX64.test(revision) && !this.revisionInUse(revision, '')) this.unlink(`${revision}.json`);
    }
  }
}

function factsLine(facts: LibraryFacts, pkg: ResolvedLibraryPackage): string {
  const parts = [`Adds ${facts.bots.length} new bots: ${facts.bots.map(bot => bot.role ? `${bot.name} (${bot.role})` : bot.name).join(', ')}`];
  if (facts.skills.length) parts.push(`Skills: ${facts.skills.join(', ')}`);
  if (facts.playbooks.length) parts.push(`Playbooks: ${facts.playbooks.join(', ')}`);
  if (facts.rooms.length) parts.push(`Creates rooms: ${facts.rooms.join(', ')}`);
  if (facts.routines.length) parts.push(`Routines: ${facts.routines.join(', ')} (start off)`);
  const lines = [parts.join(' · ')];
  if (facts.apps.length) lines.push(`Needs apps you connect yourself: ${facts.apps.join(', ')}. Adding connects nothing.`);
  lines.push(pkg.provenance === 'downloaded' ? 'Downloaded from the community catalog, not signed'
    : pkg.official ? 'Official Murage template' : 'Shipped with Murage, not signed');
  return lines.join('\n');
}
export const __libraryTest = { canonicalJson, existsSync };
