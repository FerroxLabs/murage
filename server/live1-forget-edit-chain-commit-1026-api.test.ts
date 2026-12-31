// LIVE-1 at the commit (design section 7 fact 3): the owner's edits of a record version forgotten at one revision lose their words and are
// owed to the word index in the Forget's own commit, not only when its job runs. The job is held (no inline step, the runner parked, as
// server/memory/revokestorm-bindpass-route-1026.test.ts does), so what the answer finds is the commit's own work. Fixture words only.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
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
const held = () => join(fixture.info.dataDir, 'revocation-held');

beforeAll(async () => {
  const hold = 'async function tick(): Promise<void> {\n  if (ticking) return;';
  const inline = 'export const INLINE_REVOCATION = { rows: 256, ms: 8 };';
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import("node:fs"), { registerHooks } = await import("node:module");
    registerHooks({ load(url, context, next) {
      if (!url.endsWith("/server/memory/memory-revocation.ts")) return next(url, context);
      let source = fs.readFileSync(new URL(url), "utf8");
      for (const anchor of [${JSON.stringify(hold)}, ${JSON.stringify(inline)}]) if (source.split(anchor).length !== 2) throw new Error("live1 fixture anchor moved: " + anchor);
      source = source.replace(${JSON.stringify(hold)}, ${JSON.stringify(hold)} + "\\n  if (fixtureHeld()) { setTimeout(() => void tick(), 100); return; }")
        .replace(${JSON.stringify(inline)}, "export const INLINE_REVOCATION = { rows: 256, ms: 0 };")
        + "\\nfunction fixtureHeld() { return __fixtureFs.existsSync(__fixturePath.join(process.env.MURAGE_DATA_DIR, 'revocation-held')); }\\nimport * as __fixtureFs from 'node:fs'; import * as __fixturePath from 'node:path';\\n";
      return { format: "module-typescript", shortCircuit: true, source };
    } });
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120_000);
afterAll(async () => { if (fixture && existsSync(held())) rmSync(held()); await fixture?.close(); });

it('LIVE-1 commit: with the job held, the Forget answer already finds P@2 and P@3 wordless and owed to the index', { timeout: 120_000 }, async () => {
  const kept = await action({ action: 'remember', actionId: 'live1-commit-p', text: 'The fixture vault code is 6630.' });
  expect(kept.status, `setup remember: ${JSON.stringify(kept.body)}`).toBe(200);
  const id = String(kept.body.record.id), first = Number(kept.body.record.version);
  for (const [i, text] of ['The fixture vault code is 6630, west wing.', 'The fixture vault code is 6630, west wing, night.'].entries()) {
    const edited = await action({ action: 'correct', id, version: first + i, text });
    expect(edited.status, `setup correct: ${JSON.stringify(edited.body)}`).toBe(200);
  }
  // every version indexed first, so the receipts the commit owes exist to be read
  await expect.poll(() => rows("SELECT count(*) AS n FROM memory_projection_receipts WHERE record_id=? AND lexical_status NOT IN ('delete-pending','deleted')", id)[0]!.n,
    { timeout: 60_000, message: 'setup: three versions indexed' }).toBe(3);
  writeFileSync(held(), '1');
  const forgot = await action({ action: 'forget', kind: 'record', id, revision: first });
  expect(forgot.status, `setup: the Forget is accepted ${JSON.stringify(forgot.body)}`).toBe(200);
  // (the hold is proven by the DROP mutant: with it the job never ends the edits before this read)
  const at = rows('SELECT version,state,text FROM memory_records WHERE id=? AND version>? ORDER BY version', id, first);
  expect(at.map(r => r.text).join('|'), 'an edit keeps its words at the Forget answer (job held)').not.toContain('6630');
  expect(rows('SELECT record_version AS v,lexical_status AS s FROM memory_projection_receipts WHERE record_id=? AND record_version>? ORDER BY record_version', id, first).map(r => `${r.v}:${r.s}`),
    'the edits are not owed to the word index at the Forget answer').toEqual([`${first + 1}:delete-pending`, `${first + 2}:delete-pending`]);
  const again = () => action({ action: 'forget', kind: 'record', id, revision: first });
  expect.soft((await again()).body).toMatchObject({ already: true, derivedCleanup: 'pending' });
  rmSync(held());
  await expect.poll(async () => (await api('GET', '/api/memory/status')).body?.deletion?.pending, { timeout: 60_000 }).toBe(0);
  expect((await again()).body).toMatchObject({ already: true, derivedCleanup: 'complete' });
  expect(rows('SELECT text FROM memory_records WHERE id=?', id).map(r => r.text).join('|'), 'words back after the job').not.toContain('6630');
});
