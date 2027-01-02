// LIVE-1 (design section 7 fact 3, _small/DESIGN-MEMHOLD-1026.md:141): a record Forget at one revision also ends the owner's edits of that
// revision (later versions of the same id an edge chain leads to from it), on a started server through POST /api/memory/action.
// Fixture words only. LIVE-2 (:190) is the source Forget row: the edit is not readable once the Forget answers.
import { DatabaseSync } from 'node:sqlite';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const rows = (sql: string, ...args: Array<string | number>) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return db.prepare(sql).all(...args) as Array<Record<string, any>>; } finally { db.close(); }
};
const action = (body: Record<string, unknown>) => api('POST', '/api/memory/action', body);
const holdFile = () => join(fixture.info.dataDir, 'source-revocation-held');
const textAt = (id: string, version: number) => String(rows('SELECT text FROM memory_records WHERE id=? AND version=?', id, version)[0]?.text ?? '');
const listHolds = async (query: string, words: string) => JSON.stringify((await action({ action: 'list', query })).body ?? null).includes(words);
/** remember P@1, then `edits` owner corrections of the newest version: P@2 .. P@1+edits, same id */
async function chain(tag: string, words: string, edits: string[]) {
  const kept = await action({ action: 'remember', actionId: `live1-chain-${tag}`, text: words });
  expect(kept.status, `setup remember: ${JSON.stringify(kept.body)}`).toBe(200);
  const id = String(kept.body.record.id);
  let version = Number(kept.body.record.version);
  for (const text of edits) {
    const edited = await action({ action: 'correct', id, version, text });
    expect(edited.status, `setup correct: ${JSON.stringify(edited.body)}`).toBe(200);
    version += 1;
  }
  expect(rows('SELECT state FROM memory_records WHERE id=? ORDER BY version', id).map(r => r.state), 'setup: one active newest version')
    .toEqual([...edits.map(() => 'superseded'), 'active']);
  return { id, first: Number(kept.body.record.version) };
}
async function drained() {
  await expect.poll(async () => (await api('GET', '/api/memory/status')).body?.deletion?.pending, { timeout: 60_000 }).toBe(0);
}

beforeAll(async () => {
  const tick = 'async function tick(): Promise<void> {\n  if (ticking) return;';
  const inline = 'export const INLINE_REVOCATION = { rows: 256, ms: 8 };';
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    await import(${JSON.stringify(new URL('./testing/idle-load-preload.mjs', import.meta.url).href)});
    const { readFileSync } = await import('node:fs'), { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/server/memory/memory-revocation.ts')) return next(url, context);
      let source = readFileSync(new URL(url), 'utf8');
      const tick = ${JSON.stringify(tick)}, inline = ${JSON.stringify(inline)};
      if (source.split(tick).length !== 2 || source.split(inline).length !== 2) throw Error('revocation fixture boundary moved');
      source = source.replace(tick, tick + '\\n  if (sourceRevocationHeld()) { setTimeout(() => void tick(), 100); return; }')
        .replace(inline, 'export const INLINE_REVOCATION = { rows: 256, get ms() { return sourceRevocationHeld() ? 0 : 8; } };');
      source += "\\nimport { existsSync as hasHold } from 'node:fs'; import { join as holdPath } from 'node:path';";
      source += "\\nfunction sourceRevocationHeld() { return hasHold(holdPath(process.env.MURAGE_DATA_DIR, 'source-revocation-held')); }";
      return { format: 'module-typescript', shortCircuit: true, source };
    } });
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it('LIVE-1: a record Forget at revision 1 ends the owner edits P@2 and P@3 (words, list, inspect, index receipts); an unrelated record stays', { timeout: 120_000 }, async () => {
  const other = await action({ action: 'remember', actionId: 'live1-other', text: 'The fixture boat is called Heron.' });
  expect(other.status, 'setup: unrelated record').toBe(200);
  const { id, first } = await chain('p', 'The fixture gate code is 4827.', ['The fixture gate code is 4827, side door.', 'The fixture gate code is 4827, side door, after six.']);
  const forgot = await action({ action: 'forget', kind: 'record', id, revision: first });
  expect(forgot.status, `setup: the Forget is accepted ${JSON.stringify(forgot.body)}`).toBe(200);
  await drained();
  const p2 = textAt(id, first + 1), p3 = textAt(id, first + 2);
  expect(p2, 'P@2 (owner edit of the forgotten version) keeps the forgotten words').not.toContain('4827');
  expect(p3, 'P@3 (edit of the edit) keeps the forgotten words').not.toContain('4827');
  expect(await listHolds('gate code', 'side door'), 'the owner list still shows an edit of the forgotten fact').toBe(false);
  const inspect = await action({ action: 'inspect', id, version: first + 2 });
  expect(JSON.stringify(inspect.body ?? null), 'inspect of P@3 still shows the words').not.toContain('side door');
  expect(rows("SELECT revision FROM memory_tombstones WHERE target_type='record' AND target_id=? AND reason='owner-forget' ORDER BY revision", id).map(r => r.revision),
    'each edit has its own record tombstone (a restored older backup ends it again)').toEqual([first, first + 1, first + 2]);
  expect(rows("SELECT record_version FROM memory_projection_receipts WHERE record_id=? AND lexical_status NOT IN ('delete-pending','deleted')", id),
    'an edit is still owed to the word index').toEqual([]);
  const otherId = String(other.body.record.id);
  expect(textAt(otherId, Number(other.body.record.version)), 'an unrelated record the owner never forgot is kept').toBe('The fixture boat is called Heron.');
  expect(await listHolds('boat', 'Heron'), 'the unrelated record is still listed').toBe(true);
});

it('LIVE-1 middle: a Forget at revision 2 ends P@3 (its edit) and keeps P@1, which no chain from P@2 reaches', { timeout: 120_000 }, async () => {
  const { id, first } = await chain('m', 'The fixture locker is number 3391.', ['The fixture locker is number 3391, top row.', 'The fixture locker is number 3391, top row, blue tag.']);
  const forgot = await action({ action: 'forget', kind: 'record', id, revision: first + 1 });
  expect(forgot.status, `setup: the Forget is accepted ${JSON.stringify(forgot.body)}`).toBe(200);
  await drained();
  expect(textAt(id, first + 2), 'P@3 (edit of the forgotten P@2) keeps the forgotten words').not.toContain('3391');
  expect(textAt(id, first), 'P@1, the version before the forgotten one, is kept').toBe('The fixture locker is number 3391.');
});

it('LIVE-2: once a source Forget answers, the owner same-id edit of a record resting on it is not readable', { timeout: 180_000 }, async () => {
  const kept = await action({ action: 'remember', actionId: 'live1-chain-s', text: 'The fixture safe opens with 7154.' });
  expect(kept.status, `setup remember: ${JSON.stringify(kept.body)}`).toBe(200);
  const id = String(kept.body.record.id), first = Number(kept.body.record.version);
  // P@1 rests on an owner message (as a learned fact does): seeded while the server is stopped, ids and fixture words only
  await fixture.stop();
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  try {
    db.exec('PRAGMA foreign_keys=OFF');
    const scope = String(db.prepare('SELECT scope_id FROM memory_records WHERE id=? AND version=?').get(id, first)!.scope_id);
    const words = 'The fixture safe opens with 7154.';
    db.prepare("INSERT INTO memory_sources VALUES('live2-src',?,'live2-thread','live2-msg',NULL,1,'live2-h1','message','owner','ok',NULL,'active')").run(scope);
    db.prepare("INSERT INTO memory_source_versions VALUES('live2-src',1,'live2-h1',?,?)").run(JSON.stringify({ text: words }), Date.now());
    db.prepare("INSERT INTO memory_evidence VALUES(?,?,'live2-src',1,0,?)").run(id, first, Buffer.byteLength(words));
  } finally { db.close(); }
  await fixture.restart();
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  const edited = await action({ action: 'correct', id, version: first, text: 'The fixture safe opens with 7154, left dial.' });
  expect(edited.status, `setup correct: ${JSON.stringify(edited.body)}`).toBe(200);
  await expect.poll(() => listHolds('safe', 'left dial'), { timeout: 10_000 }).toBe(true);
  writeFileSync(holdFile(), '');
  try {
    const forgot = await action({ action: 'forget', kind: 'source', id: 'live2-src' });
    expect(forgot.status, `setup: the source Forget is accepted ${JSON.stringify(forgot.body)}`).toBe(200);
    expect(forgot.body.derivedCleanup).toBe('pending');
    expect(textAt(id, first + 1), 'the stored edit is still awaiting cleanup').toContain('left dial');
    expect.soft(await listHolds('safe', 'left dial'), 'the owner list shows the edit at the Forget answer').toBe(false);
    const inspect = await action({ action: 'inspect', id, version: first + 1 });
    expect(inspect.status).toBe(200);
    expect(inspect.body).toMatchObject({ forgotten: true, record: { text: '' }, evidence: [], earlier: [] });
    expect(JSON.stringify(inspect.body), 'the whole inspect response omits the forgotten phrase').not.toMatch(/left dial|7154/i);
  } finally { rmSync(holdFile()); }
  await expect.poll(async () => ({
    pending: (await api('GET', '/api/memory/status')).body?.deletion?.pending,
    text: textAt(id, first + 1),
  }), { timeout: 60_000, message: 'the job removes the words from P@2 and clears its debt' })
    .toMatchObject({ pending: 0, text: expect.not.stringContaining('7154') });
});

it('LIVE-1 twice: a Forget of P@2, then of P@1 (whose edit chain holds the already-tombstoned P@2), is accepted and ends P@1', { timeout: 120_000 }, async () => {
  const { id, first } = await chain('t', 'The fixture shed key is under 2208.', ['The fixture shed key is under 2208, red pot.', 'The fixture shed key is under 2208, red pot, left.']);
  const later = await action({ action: 'forget', kind: 'record', id, revision: first + 1 });
  expect(later.status, `setup: the first Forget is accepted ${JSON.stringify(later.body)}`).toBe(200);
  await drained();
  const again = await action({ action: 'forget', kind: 'record', id, revision: first });
  expect(again.status, `the second Forget is refused: ${JSON.stringify(again.body)}`).toBe(200);
  await drained();
  expect(rows('SELECT group_concat(text,\'|\') AS t FROM memory_records WHERE id=?', id)[0]!.t ?? '', 'P@1 keeps the forgotten words').not.toContain('2208');
});
