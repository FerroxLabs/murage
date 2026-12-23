// SPDX-License-Identifier: AGPL-3.0-or-later
import { beforeEach, expect, it } from 'vitest';
import { InternalCapabilities } from '../internal-capabilities.ts';
import { fixtureMemoryAccess } from '../testing/recall-access-fixture.ts';
import { assertMemoryAccess, memoryAccess, reconcileMemoryRoster, type MemoryRoster } from './policy.ts';
import { freshDataDir, THREAD } from './testing/recall-fixture.ts';

beforeEach(() => freshDataDir('active'));

it('an active memory capability needs a roster seat before recall preparation', () => {
  const roster: MemoryRoster = { memoryRosterRevision: 1, bots: [{ id: 'bot', threadId: THREAD }], groups: [] };
  reconcileMemoryRoster(roster);
  const registry = new InternalCapabilities(), generation = registry.begin('bot', THREAD);
  const token = registry.mint({ botId: 'bot', threadId: THREAD, generation, depth: 0, kind: 'memory', skillAuthoring: false });
  const claim = registry.resolve(`Bearer ${token}`)!;

  // ONEINDEX admits a seated reader from the scope set before a view is built.
  expect(() => memoryAccess(registry, claim, () => ({ ...roster, bots: [] }))).toThrow('MEMORY_SCOPE_DENIED');
  const issued = memoryAccess(registry, claim, () => roster);
  expect(issued.scopeIds.length).toBeGreaterThan(0);
  expect(() => assertMemoryAccess(issued)).not.toThrow();
  const prepared = fixtureMemoryAccess(registry, claim, () => roster);
  expect(prepared.view).toEqual(issued.view);
});

it('legacy fixture admission keeps the scope set for a roster factory without a revision', () => {
  const roster: MemoryRoster = { bots: [{ id: 'bot', threadId: THREAD }], groups: [] };
  reconcileMemoryRoster(roster);
  const registry = new InternalCapabilities(), generation = registry.begin('bot', THREAD);
  const token = registry.mint({ botId: 'bot', threadId: THREAD, generation, depth: 0, kind: 'memory', skillAuthoring: false });
  const claim = registry.resolve(`Bearer ${token}`)!;
  const read = () => ({ ...roster });
  const prepared = fixtureMemoryAccess(registry, claim, read);
  expect(prepared.scopeIds.length).toBeGreaterThan(0);
  expect(fixtureMemoryAccess(registry, claim, read).view).toEqual(prepared.view);
  expect(memoryAccess(registry, claim, () => ({ ...roster, memoryRosterRevision: 1 })).scopeIds).toEqual(prepared.scopeIds);
});

it('a fixture roster factory keeps live structural revision checks after admission', () => {
  let threads = [{ id: 'bot', threadId: THREAD, section: 'Original team' }];
  const roster = () => ({ bots: threads, groups: [] });
  reconcileMemoryRoster(roster());
  const registry = new InternalCapabilities(), generation = registry.begin('bot', THREAD);
  const token = registry.mint({ botId: 'bot', threadId: THREAD, generation, depth: 0, kind: 'memory', skillAuthoring: false });
  const access = fixtureMemoryAccess(registry, registry.resolve(`Bearer ${token}`)!, roster);
  expect(() => assertMemoryAccess(access)).not.toThrow();
  threads = [{ id: 'bot', threadId: THREAD, section: 'Changed team' }];
  reconcileMemoryRoster(roster());
  // MAIN n4:12371 keeps owner recall live across unrelated roster edits.
  expect(() => assertMemoryAccess(access)).not.toThrow();
  threads = [{ id: 'bot', threadId: 'other-thread', section: 'Changed team' }];
  reconcileMemoryRoster(roster());
  expect(() => assertMemoryAccess(access)).toThrow('MEMORY_SCOPE_DENIED');
});
