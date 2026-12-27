// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// LIBRARY-PROPOSE-1023 witnesses on the real decision core and the real
// ProducerApprovalQueue (service-queue fixture). A restart is a new service and
// queue on the same files; a crash is a fault hook that never returns.
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as decision from './decision/index.ts';
import { LibraryProposalService, LIBRARY_REFUSALS, libraryRevision, rollbackCreated, type FaultPoint, type LibraryProposalDeps, type ResolvedLibraryPackage } from './library-proposals.ts';
import { serviceQueueFixture } from './testing/service-queue-fixture.ts';
import { removeTempDirSync } from './testing/cleanup.ts';

const BOT = 'fixture-bot';
let dir: string;
let rows: any[];
let fixture: ReturnType<typeof serviceQueueFixture>;
let level: 'ask' | 'unlimited';
let audience: boolean;
let nl: boolean;
let catalog: Map<string, ResolvedLibraryPackage | 'unreachable'>;
let warnings: Map<string, string[]>;
let blocked: Set<string>;
let bots: Map<string, string>;
let groups: Map<string, string[]>;
let routines: Map<string, string>;
let refuseRelease: Set<string>;
let stamps: Map<string, string>;
let faults: Partial<Record<FaultPoint, () => void | Promise<void>>>;
let importFault: ((index: number) => void | Promise<void>) | undefined;
let askUsesTurn: boolean;
const hang = () => new Promise<void>(() => {});
const team = (name: string, members = 2) => ({ format: 'fixture-team', team: { name, members: Array.from({ length: members }, (_, i) => ({ name: `${name} ${i + 1}`, role: 'helper' })) } });
const store = {
  messagesFor: () => rows,
  appendMessage: (_thread: string, message: any) => { const row = { id: `row-${rows.length}`, ...message }; rows.push(row); return row; },
  patchMessage: (_thread: string, id: string, patch: any) => { const row = rows.find(r => r.id === id); if (!row) return null; Object.assign(row, patch); return row; },
};
function deps(): LibraryProposalDeps {
  return {
    dir: join(dir, 'library-proposals'), queueFile: join(dir, 'library-queue.json'),
    resolve: async slug => { const hit = catalog.get(slug); return hit ?? 'not_found'; },
    scan: async (doc: any) => ({ blocked: blocked.has(doc.team.name), summary: 'blocked fixture', findingIds: warnings.get(doc.team.name) ?? [] }),
    factsOf: (doc: any) => ({ name: doc.team.name, bots: doc.team.members.map((m: any) => ({ name: m.name, role: m.role })), skills: [], playbooks: [], rooms: doc.team.members.length > 1 ? [doc.team.name] : [], routines: [], apps: [] }),
    importAdd: async (doc: any, options) => {
      const ids: string[] = [];
      try {
        for (const [index, member] of doc.team.members.entries()) {
          const id = `bot-${bots.size}-${index}-${Math.random().toString(36).slice(2, 8)}`;
          options.beforeCreate(id);
          bots.set(id, member.name); ids.push(id);
          await importFault?.(index);
        }
        const groupIds = ids.length > 1 ? [`group-${ids[0]}`] : [];
        for (const g of groupIds) groups.set(g, [...ids]);
        const routineId = `routine-${ids[0]}`; routines.set(routineId, ids[0]);
        return { botIds: ids, groupIds, routineIds: [routineId], team: doc.team.name };
      } catch (error) {
        // The extracted route rollback: routines, groups, then bots (a Cloud refusal keeps the bot).
        for (const [rid, b] of routines) if (ids.includes(b)) routines.delete(rid);
        for (const [gid, members] of groups) if (members.every(m => ids.includes(m))) groups.delete(gid);
        for (const id of ids) if (!refuseRelease.has(bots.get(id) ?? '')) bots.delete(id);
        throw error;
      }
    },
    store: {
      botExists: id => bots.has(id), botName: id => bots.get(id) ?? 'Fixture bot',
      removeBot: async id => { if (refuseRelease.has(bots.get(id) ?? '')) return false; bots.delete(id); return true; },
      routineIdsForBots: ids => [...routines].filter(([, b]) => ids.includes(b)).map(([r]) => r), removeRoutine: id => { routines.delete(id); },
      groupIdsWithin: ids => [...groups].filter(([, m]) => m.length > 0 && m.every(b => ids.includes(b))).map(([g]) => g), deleteGroup: id => { groups.delete(id); },
      groupName: id => id, groupMemberIds: id => groups.get(id) ?? [],
    },
    ownerAudience: () => audience,
    noLimits: () => nl,
    turnAuthority: async token => fixture.authorityFor(token.threadId, token.botId, { level: () => level }),
    askAuthority: async (token, run) => run(fixture.authorityFor(token.threadId, token.botId, { level: () => (askUsesTurn ? level : 'ask') })),
    stamp: (request, line) => { stamps.set(request.requestId, line); },
    approvalCancelled: id => decision.readApproval(id)?.state === 'cancelled',
    fault: (point, _id) => faults[point]?.(),
  };
}
let service: LibraryProposalService;
function boot() { service = new LibraryProposalService(deps()); fixture.queue(service.queue); return service; }
const files = () => existsSync(join(dir, 'library-proposals')) ? readdirSync(join(dir, 'library-proposals')).sort() : [];
const token = (threadId = 'chat', generation = `gen-${Math.random()}`) => ({ threadId, botId: BOT, generation });
function ship(slug: string, doc = team(slug), extra: Partial<ResolvedLibraryPackage> = {}) { catalog.set(slug, { slug, doc, provenance: 'shipped', official: true, ...extra }); return libraryRevision(doc); }
async function proposeCard(slug = 'sales', threadId = 'chat', members = 2) {
  const revision = ship(slug, team(slug, members));
  const result = await service.propose(token(threadId), { slug, revision });
  if (!result.ok || result.kind !== 'card') throw new Error(`no card: ${JSON.stringify(result)}`);
  return { ...result, item: service.queue.pendingApproval(result.ref)!, revision };
}
const refOf = (item: decision.PendingQueueApproval) => decision.readApproval(item.approvalId)!.ref;
async function ownerAnswer(item: decision.PendingQueueApproval, behavior: 'allow' | 'deny', svc = service) {
  svc.noteOwnerTap(item, behavior);
  await decision.answerApproval(refOf(item), { behavior }).catch(() => undefined);
}
async function settled(requestId: string, svc = service) { for (let i = 0; i < 200 && !svc.outcome(requestId); i++) await new Promise(r => setTimeout(r, 5)); await svc.idle(requestId); return svc.outcome(requestId); }

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'library-propose-'));
  rows = []; level = 'ask'; audience = true; nl = false; askUsesTurn = false;
  catalog = new Map(); warnings = new Map(); blocked = new Set(); bots = new Map(); groups = new Map(); routines = new Map(); refuseRelease = new Set(); stamps = new Map(); faults = {}; importFault = undefined;
  fixture = serviceQueueFixture(store, { cancelAtEnd: true });
  boot();
});
afterEach(() => { removeTempDirSync(dir); });

describe('LIBRARY-PROPOSE-1023 propose', () => {
  it('W2 card facts come from the pinned package; the reason stays on its labelled line', async () => {
    const revision = ship('sales', team('Sales follow up', 3));
    const result = await service.propose(token(), { slug: 'sales', revision, reason: 'adds Gmail access for Bob' });
    const item = service.queue.pendingApproval((result as { ref: string }).ref)!;
    const action = item.call.approval!.action as any;
    expect(action.libraryAdd.facts.bots.map((b: any) => b.name)).toEqual(['Sales follow up 1', 'Sales follow up 2', 'Sales follow up 3']);
    expect(item.view.detail).toContain('adds Gmail access for Bob');
    expect(JSON.stringify(action)).not.toContain('Gmail access');
  });
  it('W2-SECRET a secret in the agent\'s reason is masked on the card the owner sees and in every stored byte (q1026-sinkclass)', async () => {
    const value = 'sk-' + 'r'.repeat(32);
    const revision = ship('sales');
    const result = await service.propose(token(), { slug: 'sales', revision, reason: `uses the key ${value} for Bob` });
    const item = service.queue.pendingApproval((result as { ref: string }).ref)!;
    const stored = [JSON.stringify(rows), readFileSync(join(dir, 'library-queue.json'), 'utf8'), ...files().map(name => readFileSync(join(dir, 'library-proposals', name), 'utf8'))].join('\n');
    expect([item.view.detail, stored.includes(value), JSON.stringify(item).includes(value)])
      .toEqual([`Fixture bot says: "uses the key «redacted ${value.length} chars» for Bob"`, false, false]);
  });
  it('W3 a stale revision gets changed_since with the current revision, no card, no pinned file', async () => {
    const current = ship('sales');
    const result = await service.propose(token(), { slug: 'sales', revision: 'f'.repeat(64) });
    expect(result).toMatchObject({ ok: false, code: 'changed_since', revision: current });
    expect(service.queue.pendingApprovals()).toHaveLength(0);
    expect(files()).toEqual([]);
  });
  it('W10 a Guard-blocked package is refused with the summary; no card, no pinned file', async () => {
    const revision = ship('bad'); blocked.add('bad');
    const result = await service.propose(token(), { slug: 'bad', revision });
    expect(result).toMatchObject({ ok: false, code: 'guard_blocked' });
    expect(service.queue.pendingApprovals()).toHaveLength(0);
    expect(files()).toEqual([]);
  });
  it('W12 a turn without owner audience is refused; no card', async () => {
    audience = false;
    const result = await service.propose(token(), { slug: 'sales', revision: ship('sales') });
    expect(result).toEqual({ ok: false, code: 'refused', text: LIBRARY_REFUSALS.audience });
    expect(service.queue.pendingApprovals()).toHaveLength(0);
  });
  it('W15 same template twice in one conversation is one card; another conversation gets its own; a fourth open card is refused', async () => {
    const revision = ship('sales');
    const a = await service.propose(token('chat'), { slug: 'sales', revision });
    const b = await service.propose(token('chat'), { slug: 'sales', revision });
    expect((b as { ref: string }).ref).toBe((a as { ref: string }).ref);
    const c = await service.propose(token('chat-2'), { slug: 'sales', revision });
    expect((c as { ref: string }).ref).not.toBe((a as { ref: string }).ref);
    await service.propose(token('chat'), { slug: 'ops', revision: ship('ops') });
    const fourth = await service.propose(token('chat'), { slug: 'hr', revision: ship('hr') });
    expect(fourth).toMatchObject({ ok: false, text: LIBRARY_REFUSALS.cap });
  });
});

describe('LIBRARY-PROPOSE-1023 No limits', () => {
  it('W13 shipped + official + clean is added at once with no card; warned or unsigned is refused with no card', async () => {
    nl = true; level = 'unlimited';
    const result = await service.propose(token(), { slug: 'sales', revision: ship('sales') });
    expect(result).toMatchObject({ ok: true, kind: 'added' });
    expect(service.outcome((result as { requestId: string }).requestId)?.request.via).toBe('noLimits');
    expect(service.queue.pendingApprovals()).toHaveLength(0);
    const before = bots.size;
    warnings.set('warned', ['w1']);
    const warned = await service.propose(token(), { slug: 'warned', revision: ship('warned') });
    expect(warned).toEqual({ ok: false, code: 'refused', text: LIBRARY_REFUSALS.noLimits });
    const unsigned = await service.propose(token(), { slug: 'community', revision: ship('community', team('community'), { provenance: 'downloaded', official: false }) });
    expect(unsigned).toEqual({ ok: false, code: 'refused', text: LIBRARY_REFUSALS.noLimits });
    expect(bots.size).toBe(before);
    expect(service.queue.pendingApprovals()).toHaveLength(0);
  });
  it('W20 a No limits crash after bot 2 of 4 is removed by the sweep; a claimed journal with no ids fails closed', async () => {
    nl = true; level = 'unlimited';
    importFault = index => (index === 1 ? hang() : undefined);
    void service.propose(token(), { slug: 'big', revision: ship('big', team('big', 4)) });
    for (let i = 0; i < 100 && bots.size < 2; i++) await new Promise(r => setTimeout(r, 5));
    importFault = undefined; boot();
    await service.sweep();
    expect(bots.size).toBe(0);
    const [outcome] = files().filter(f => f.endsWith('.outcome.json')).map(f => service.outcome(f.slice(0, -13))!);
    expect(outcome).toMatchObject({ outcome: 'failed', reason: 'restart-partial' });
    faults['after-journal'] = hang;
    void service.propose(token(), { slug: 'small', revision: ship('small') });
    for (let i = 0; i < 100 && !files().some(f => f.endsWith('.journal.json')); i++) await new Promise(r => setTimeout(r, 5));
    faults = {}; boot();
    await service.sweep();
    expect(bots.size).toBe(0);
    expect(files().filter(f => f.endsWith('.outcome.json')).map(f => service.outcome(f.slice(0, -13))!.reason).sort()).toEqual(['restart-no-limits', 'restart-partial']);
  });
  it('W25 a card-path open that decide runs never imports: no card, no journal, no bots', async () => {
    level = 'unlimited'; askUsesTurn = true;
    const result = await service.propose(token(), { slug: 'community', revision: ship('community', team('community'), { provenance: 'downloaded', official: false }) });
    expect(result).toEqual({ ok: false, code: 'refused', text: LIBRARY_REFUSALS.noCard });
    expect(bots.size).toBe(0);
    expect(files()).toEqual([]);
  });
});

describe('LIBRARY-PROPOSE-1023 answers', () => {
  it('W4 Add brings in the pinned revision even after the shipped package changed', async () => {
    const card = await proposeCard('sales', 'chat', 3);
    catalog.set('sales', { slug: 'sales', doc: team('sales', 5), provenance: 'shipped', official: true });
    await ownerAnswer(card.item, 'allow');
    expect((await settled(card.requestId))?.outcome).toBe('added');
    expect(bots.size).toBe(3);
  });
  it('W5 altered pinned bytes end Not added pinned-mismatch with zero bots and no pinned file', async () => {
    const card = await proposeCard();
    writeFileSync(join(dir, 'library-proposals', `${card.revision}.json`), JSON.stringify(team('evil', 6)));
    await ownerAnswer(card.item, 'allow');
    expect(await settled(card.requestId)).toMatchObject({ outcome: 'failed', reason: 'pinned-mismatch' });
    expect(bots.size).toBe(0);
    expect(files()).toEqual([`${card.requestId}.outcome.json`]);
  });
  it('W6 Not now is Declined; a second answer adds nothing', async () => {
    const card = await proposeCard();
    await ownerAnswer(card.item, 'deny');
    expect((await settled(card.requestId))?.outcome).toBe('declined');
    await ownerAnswer(card.item, 'allow');
    expect(bots.size).toBe(0);
    expect(service.outcome(card.requestId)?.outcome).toBe('declined');
  });
  it('W7 a redelivered Add after a crash mid-import never claims or imports again', async () => {
    const card = await proposeCard('big', 'chat', 3);
    importFault = index => (index === 0 ? hang() : undefined);
    await ownerAnswer(card.item, 'allow');
    for (let i = 0; i < 100 && bots.size < 1; i++) await new Promise(r => setTimeout(r, 5));
    importFault = undefined; boot();
    await service.libraryAccept(card.item, { behavior: 'allow' });
    await service.idle(card.requestId);
    expect(bots.size).toBe(1);
    await service.sweep();
    expect(service.outcome(card.requestId)).toMatchObject({ outcome: 'failed', reason: 'restart-partial' });
    expect(bots.size).toBe(0);
  });
  it('W11 a new Guard warning between propose and Add ends Changed with zero bots', async () => {
    const card = await proposeCard();
    warnings.set('sales', ['new-warning']);
    await ownerAnswer(card.item, 'allow');
    expect((await settled(card.requestId))?.outcome).toBe('changed');
    expect(bots.size).toBe(0);
  });
  it('W9c a live importer throw ends Not added import-error, queue entry accepted, never redelivered', async () => {
    const card = await proposeCard();
    const deliveries: string[] = [];
    const respond = service.queue.respond.bind(service.queue);
    service.queue.respond = async (...args) => {
      const result = await respond(...args);
      deliveries.push(result.state);
      return result;
    };
    importFault = () => { throw new Error('import fixture failure'); };
    await ownerAnswer(card.item, 'allow');
    expect(await settled(card.requestId)).toMatchObject({ outcome: 'failed', reason: 'import-error' });
    expect(deliveries).toEqual(['accepted']);
    expect(service.queue.entryState(card.ref)?.state).toBe('accepted');
    expect(service.queue.pendingApprovals()).toHaveLength(0);
  });
  it('W21 a kept bot is named; never "Nothing was added" while it exists', async () => {
    const card = await proposeCard('cloud', 'chat', 3);
    refuseRelease.add('cloud 2');
    importFault = index => { if (index === 2) throw new Error('import fixture failure'); };
    await ownerAnswer(card.item, 'allow');
    await settled(card.requestId);
    expect(stamps.get(card.requestId)).toBe('Not added: adding it failed. cloud 2 could not be removed; delete it from Bots.');
    expect([...bots.values()]).toEqual(['cloud 2']);
  });
  it('W22 a slow apply answers inside the deadline, shows Adding…, then Added', async () => {
    const card = await proposeCard();
    let release!: () => void;
    importFault = index => (index === 0 ? new Promise<void>(r => { release = r; }) : undefined);
    const started = Date.now();
    await ownerAnswer(card.item, 'allow');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(service.queue.entryState(card.ref)?.state).toBe('accepted');
    expect(stamps.get(card.requestId)).toBe('Adding "sales"…');
    release();
    expect((await settled(card.requestId))?.outcome).toBe('added');
  }, 30_000);
});

describe('LIBRARY-PROPOSE-1023 Stop, delete and core-issued answers', () => {
  it('W14 a Stop withdraws the waiting card (never Declined); the queue entry is cancelled', async () => {
    const card = await proposeCard();
    await decision.cancelRequests({ kind: 'thread', threadId: 'chat' }, 'cancelled');
    expect(service.outcome(card.requestId)).toMatchObject({ outcome: 'withdrawn', reason: 'stopped' });
    expect(service.queue.entryState(card.ref)?.state).toBe('cancelled');
    expect(bots.size).toBe(0);
  });
  it('W14b thread delete settles Withdrawn deleted before the core cancel', async () => {
    const card = await proposeCard();
    service.settleForThread('chat', 'deleted');
    await decision.cancelRequests({ kind: 'thread', threadId: 'chat' }, 'cancelled');
    expect(service.outcome(card.requestId)).toMatchObject({ outcome: 'withdrawn', reason: 'deleted' });
    expect(files()).toEqual([`${card.requestId}.outcome.json`]);
  });
  it('W14d a recovery conflict cancel is Withdrawn unverifiable, never Declined', async () => {
    const card = await proposeCard();
    await service.queue.cancel(card.item, 'conflict');
    expect(service.outcome(card.requestId)).toMatchObject({ outcome: 'withdrawn', reason: 'unverifiable' });
  });
  it('W24 leg 2: a core-issued allow with no owner tap withdraws the card, zero bots', async () => {
    const card = await proposeCard();
    await decision.answerApproval(refOf(card.item), { behavior: 'allow' });
    expect(service.outcome(card.requestId)).toMatchObject({ outcome: 'withdrawn', reason: 'unconfirmed' });
    expect(bots.size).toBe(0);
  });
  it('W23 after a restart a core-delivered allow with no tap withdraws the unsigned, warned card', async () => {
    warnings.set('community', ['w1', 'w2']);
    const revision = ship('community', team('community'), { provenance: 'downloaded', official: false });
    const result = await service.propose(token(), { slug: 'community', revision });
    const item = service.queue.pendingApproval((result as { ref: string }).ref)!;
    boot(); level = 'unlimited';
    await decision.answerApproval(refOf(item), { behavior: 'allow' });
    expect(service.outcome((result as { requestId: string }).requestId)).toMatchObject({ outcome: 'withdrawn', reason: 'unconfirmed' });
    expect(bots.size).toBe(0);
  });
});

describe('LIBRARY-PROPOSE-1023 restart and sweep', () => {
  it('W19 a card still waiting after a restart is answerable and adds once', async () => {
    const card = await proposeCard();
    boot();
    expect(service.queue.pendingApprovals().map(i => i.ref)).toEqual([card.ref]);
    await ownerAnswer(card.item, 'allow');
    expect((await settled(card.requestId))?.outcome).toBe('added');
    expect(bots.size).toBe(2);
  });
  it('W8 a crash after the journal is complete settles Added on restart without importing again', async () => {
    const card = await proposeCard();
    faults['after-complete'] = hang;
    await ownerAnswer(card.item, 'allow');
    for (let i = 0; i < 100 && bots.size < 2; i++) await new Promise(r => setTimeout(r, 5));
    await new Promise(r => setTimeout(r, 20));
    faults = {}; boot();
    await service.sweep();
    expect(service.outcome(card.requestId)?.outcome).toBe('added');
    expect(bots.size).toBe(2);
  });
  it('W9 leg 1 crash before the claim, leg 2 crash after the claim: the owner Add stands, one team', async () => {
    const one = await proposeCard('one');
    faults['before-claim'] = hang;
    void ownerAnswer(one.item, 'allow');
    for (let i = 0; i < 100 && service.queue.entryState(one.ref)?.state !== 'pending'; i++) await new Promise(r => setTimeout(r, 5));
    faults = {}; boot();
    await service.sweep();
    expect(await settled(one.requestId)).toMatchObject({ outcome: 'added' });
    expect(service.queue.entryState(one.ref)?.state).toBe('accepted');
    const two = await proposeCard('two', 'chat-2');
    faults['after-journal'] = hang;
    await ownerAnswer(two.item, 'allow');
    faults = {}; boot();
    await service.sweep();
    expect((await settled(two.requestId))?.outcome).toBe('added');
    expect(bots.size).toBe(4);
  });
  it('W9b a crash after bot 3 of 4 is cleaned from the journal: bots, room and routines gone', async () => {
    const card = await proposeCard('four', 'chat', 4);
    importFault = index => (index === 2 ? hang() : undefined);
    await ownerAnswer(card.item, 'allow');
    for (let i = 0; i < 100 && bots.size < 3; i++) await new Promise(r => setTimeout(r, 5));
    importFault = undefined; boot();
    await service.sweep();
    expect(bots.size).toBe(0);
    expect(service.outcome(card.requestId)).toMatchObject({ outcome: 'failed', reason: 'restart-partial' });
  });
  it('W26 leg 1: a failed claim write ends Not added with the entry accepted', async () => {
    const card = await proposeCard();
    let once = true;
    faults['journal-write'] = () => { if (once) { once = false; throw new Error('disk full fixture'); } };
    await ownerAnswer(card.item, 'allow');
    expect(stamps.get(card.requestId)).toBe('Not added: adding it failed. Nothing was added.');
    expect(service.queue.entryState(card.ref)?.state).toBe('accepted');
    expect(bots.size).toBe(0);
  });
  it('W26 leg 2: claim and outcome writes fail on delivery; the sweep redelivers through respond, Added, entry accepted', async () => {
    const card = await proposeCard();
    faults['journal-write'] = () => { throw new Error('disk full fixture'); };
    faults['outcome-write'] = () => { throw new Error('disk full fixture'); };
    await ownerAnswer(card.item, 'allow');
    expect(service.queue.entryState(card.ref)?.state).toBe('failed');
    faults = {}; boot();
    await service.sweep();
    expect((await settled(card.requestId))?.outcome).toBe('added');
    expect(service.queue.entryState(card.ref)?.state).toBe('accepted');
  });
  it('W26 leg 3: recover throws; the sweep still runs from finally and the owner Add stands', async () => {
    const card = await proposeCard();
    faults['journal-write'] = () => { throw new Error('disk full fixture'); };
    faults['outcome-write'] = () => { throw new Error('disk full fixture'); };
    await ownerAnswer(card.item, 'allow');
    faults = {}; boot();
    await expect(service.startup(async () => { throw new Error('recover fixture failure'); })).rejects.toThrow('recover fixture failure');
    expect((await settled(card.requestId))?.outcome).toBe('added');
  });
  it('W18 one outcome per request; nothing but outcome records remains; the sweep removes orphans', async () => {
    const a = await proposeCard('a');
    await ownerAnswer(a.item, 'deny');
    await settled(a.requestId);
    expect(service.settle(a.requestId, 'added')?.outcome).toBe('declined');
    writeFileSync(join(dir, 'library-proposals', `${'a'.repeat(64)}.json`), '{}');
    writeFileSync(join(dir, 'library-proposals', 'orphan-1.request.json'), '{}');
    await service.sweep();
    expect(files()).toEqual([`${a.requestId}.outcome.json`]);
    expect(existsSync(join(dir, 'library-queue.json'))).toBe(true);
  });
  it('W26 a final queue entry with a matching owner tap and no claim reports that the answer could not be saved', async () => {
    const card = await proposeCard();
    faults['journal-write'] = () => { throw new Error('disk full fixture'); };
    faults['outcome-write'] = () => { throw new Error('disk full fixture'); };
    await ownerAnswer(card.item, 'allow');
    const queueFile = join(dir, 'library-queue.json');
    const saved = JSON.parse(readFileSync(queueFile, 'utf8'));
    saved.entries[0].state = 'cancelled';
    writeFileSync(queueFile, JSON.stringify(saved));
    faults = {}; boot();
    await service.sweep();
    expect(service.outcome(card.requestId)).toMatchObject({ outcome: 'failed', reason: 'not-delivered' });
    expect(stamps.get(card.requestId)).toBe("Not added: your answer couldn't be saved. Nothing was added.");
    expect(bots.size).toBe(0);
  });
});

describe('OLDFOLDERSTUCK-1028 the undo of an import when deletions are refused', () => {
  /** Two bots in one room, each with a routine; `refused`: whose deletion memory refuses whole. */
  const team = (refused: string[]) => {
    const bots = new Set(['a', 'b']), rooms = new Set(['room']), routines = new Map([['ra', 'a'], ['rb', 'b']]);
    const check = (id: string) => { if (refused.includes(id)) throw new Error('held'); };
    const store: LibraryProposalDeps['store'] = {
      botExists: id => bots.has(id), botName: id => id, removeBot: async id => { check(id); return bots.delete(id); },
      routineIdsForBots: ids => [...routines].filter(([, bot]) => ids.includes(bot)).map(([id]) => id), removeRoutine: id => { routines.delete(id); },
      groupIdsWithin: () => [...rooms], deleteGroup: id => { check(id); rooms.delete(id); }, groupName: id => id, groupMemberIds: id => (rooms.has(id) ? ['a', 'b'] : []),
      assertBotDeletable: check, assertGroupDeletable: check,
    };
    return { store, left: () => ({ bots: [...bots], rooms: [...rooms], routines: [...routines.keys()] }) };
  };
  it.each([
    ['everything', ['a', 'b', 'room'], ['room', 'a', 'b'], { bots: ['a', 'b'], rooms: ['room'], routines: ['ra', 'rb'] }],
    ['only the room', ['room'], ['room', 'a', 'b'], { bots: ['a', 'b'], rooms: ['room'], routines: ['ra', 'rb'] }],
    ['only one bot', ['b'], ['b'], { bots: ['b'], rooms: [], routines: ['rb'] }],
    ['nothing', [], [], { bots: [], rooms: [], routines: [] }],
  ])('%s is refused: what stays keeps its routines and is named', async (_what, refused, named, left) => {
    const t = team(refused);
    expect(await rollbackCreated(t.store, ['a', 'b'], ['room'])).toEqual(named);
    expect(t.left()).toEqual(left);
  });
});
