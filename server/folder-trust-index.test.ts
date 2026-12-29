import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { buildFolderTrustSnapshot } from './folder-trust-index.ts';
import type { FolderTrustRecord } from './folder-trust.ts';

const reject = (folder: string, n = 0): [string, FolderTrustRecord] => [folder, { folder, decision: 'reject', source: 'card', decidedAt: n }];

it('declineCoverage is complete when every decline fits the seed projection', () => {
  const index = buildFolderTrustSnapshot(new Map([reject(resolve('/fixture/a')), reject(resolve('/fixture/b'))]));
  expect(index.declineCoverage()).toBe('complete');
  expect(index.seed.rejects.map(r => r.key)).toEqual([resolve('/fixture/a'), resolve('/fixture/b')]);
});

it('declineCoverage is incomplete on overflow and the seed carries nothing partial, while every answer stays reachable', () => {
  const records = new Map(Array.from({ length: 10_000 }, (_, n) => reject(resolve(`/fixture/workspace-${n}`), n)));
  const index = buildFolderTrustSnapshot(records);
  expect(index.declineCoverage()).toBe('incomplete');
  expect(index.seed.rejects).toEqual([]);
  expect(index.seed.trustKeys).toEqual([]);
  for (const n of [0, 1024, 9999]) expect(index.lookup(resolve(`/fixture/workspace-${n}`)).decision).toBe('reject');
  expect(index.lookup(resolve('/fixture/unrelated'))).toMatchObject({ decision: 'none', reject: null });
  expect(index.rejectCount).toBe(10_000);
});

it('declineCoverage is unknown for an unreadable store', () => {
  expect(buildFolderTrustSnapshot(new Map(), false).declineCoverage()).toBe('unknown');
});

it('lookup is exact-key; prefixLookup finds declines below a root, bounded', () => {
  const records = new Map<string, FolderTrustRecord>([
    reject(resolve('/fixture/root/one')), reject(resolve('/fixture/root/two')), reject(resolve('/fixture/other')),
    [resolve('/fixture/trusted'), { folder: resolve('/fixture/trusted'), decision: 'trust', source: 'card', decidedAt: 1, consent: 2 }],
    [resolve('/fixture/picked'), { folder: resolve('/fixture/picked'), decision: 'trust', source: 'picker', decidedAt: 2 }],
  ]);
  const index = buildFolderTrustSnapshot(records);
  expect(index.lookup(resolve('/fixture/trusted'))).toMatchObject({ decision: 'trust', consent: 2, picked: false });
  expect(index.lookup(resolve('/fixture/picked'))).toMatchObject({ decision: 'trust', consent: null, picked: true });
  expect(index.lookup(resolve('/fixture/root'))).toMatchObject({ decision: 'none' });
  expect(index.prefixLookup(resolve('/fixture/root'))).toEqual({ declines: [resolve('/fixture/root/one'), resolve('/fixture/root/two')], truncated: false });
  const many = buildFolderTrustSnapshot(new Map(Array.from({ length: 200 }, (_, n) => reject(resolve(`/fixture/deep/d-${n}`)))));
  const found = many.prefixLookup(resolve('/fixture/deep'));
  expect(found.declines.length).toBe(64);
  expect(found.truncated).toBe(true);
});

it('revision follows the decision set and not the insertion order', () => {
  const a = buildFolderTrustSnapshot(new Map([reject(resolve('/fixture/a')), reject(resolve('/fixture/b'))]));
  const b = buildFolderTrustSnapshot(new Map([reject(resolve('/fixture/b')), reject(resolve('/fixture/a'))]));
  const c = buildFolderTrustSnapshot(new Map([reject(resolve('/fixture/a'))]));
  expect(a.revision).toBe(b.revision);
  expect(a.fingerprint).toBe(b.fingerprint);
  expect(c.revision).not.toBe(a.revision);
});
