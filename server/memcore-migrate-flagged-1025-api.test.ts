// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memraw-migrate: DESIGN-MEMRAW-1025 section 9, "Step back to 1.0.24" step 2: every chat that holds a line with the no-memory flag is
// ADDED to the excluded list in the v14 rows, because 1.0.24 does not know the flag (over-exclusion, fail closed).
// Owners: this witness, server/memcore/step-back.ts excludeFlaggedChats and its call in the recovery command = lane q1025-memraw-migrate;
// the flag's writer (messages.json $.memoryOff, message-db.ts) = lane q1025-memraw-forget, not on this branch: the fixture writes the flag
// on one stored line in that lane's format while the server is stopped. The chats and their lines are real (owner route, fake engine);
// the step back is the recovery command; the list is read from the row 1.0.24's Settings reads (memory_scope_bindings memory-owner-settings).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { installationRecoveryCommand } from './installation-recovery-command.ts';
import { DatabaseSync } from './testing/sqlite-metered.ts';

const SWITCH = 'memcore-switch-on';
let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function proveOwner() {
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}
afterAll(async () => { await fixture?.close(); });

/** One started server on its own data folder, the switch on; `excludeFirst` = the owner had left the last chat out of memory already. */
async function stepBackRow(excludeFirst: boolean) {
  await fixture?.close();
  fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: ['fixture reply'] }, instrumentationSource: `
    { const fs = await import('node:fs'); const path = await import('node:path');
      process.env.MURAGE_MEMCORE = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(SWITCH)})) ? '1' : '0'; }
  ` });
  const dataDir = fixture.info.dataDir;
  writeFileSync(join(dataDir, SWITCH), '1');
  await fixture.restart(); await proveOwner();
  // two bots, one owner line in each chat (1.0.25, the switch on)
  const bots: Array<{ id: string; threadId: string }> = [];
  for (const name of ['Flagged fixture', 'Plain fixture', 'Excluded fixture']) {
    const created = await api('POST', '/api/bots', { name });
    bots.push(created.body.bot);
    await api('POST', `/api/bots/${created.body.bot.id}/messages`, { threadId: created.body.bot.threadId, text: `A line for ${name}.` });
  }
  const [flagged, plain, owned] = bots;
  // the owner had already left the third chat out of memory (Settings, the owner route): the step back adds to that list, never replaces it
  const configured = excludeFirst ? (await api('POST', '/api/memory/action', { action: 'configure', excludedThreadIds: [owned.threadId] })).status : 200;
  await fixture.stop();
  // the first chat's owner line was said while memory was paused (the flag as lane q1025-memraw-forget writes it, in the line's own json)
  const messages = new DatabaseSync(join(dataDir, 'messages.db'));
  let marked = 0, before: string[] = [];
  try {
    marked = Number(messages.prepare("UPDATE messages SET json=json_set(json,'$.memoryOff',json('true')) WHERE thread_id=? AND json_extract(json,'$.role')='user'").run(flagged.threadId).changes);
    before = messages.prepare("SELECT e.value AS id FROM memory_scope_bindings b,json_each(b.intent,'$.excludedThreadIds') e WHERE b.id='memory-owner-settings'").all().map((row: any) => String(row.id));
  } finally { messages.close(); }
  const stepped = await installationRecoveryCommand(['memory-downgrade', '--data-dir', dataDir, '--to', '14']);
  const after = new DatabaseSync(join(dataDir, 'messages.db'), { readOnly: true });
  let excluded: string[] = [], intent: Record<string, unknown> = {};
  try {
    excluded = after.prepare("SELECT e.value AS id FROM memory_scope_bindings b,json_each(b.intent,'$.excludedThreadIds') e WHERE b.id='memory-owner-settings'").all().map((row: any) => String(row.id));
    intent = JSON.parse(String(after.prepare("SELECT intent FROM memory_scope_bindings WHERE id='memory-owner-settings'").get()?.intent ?? '{}'));
  } finally { after.close(); }
  return { setup: [configured, marked, before, stepped.operation, stepped.removed], excluded, flagged: excluded.includes(flagged.threadId), plain: excluded.includes(plain.threadId), shape: 'extractorInstanceId' in intent, ids: { flagged: flagged.threadId, owned: owned.threadId } };
}

it('STEP-BACK 2: a chat holding a no-memory line joins the 1.0.24 excluded list at the step back, after the chats the owner excluded; a chat without one does not', async () => {
  const row = await stepBackRow(true);
  expect(row).toEqual({ setup: [200, 1, [row.ids.owned], 'memory-step-back', true], excluded: [row.ids.owned, row.ids.flagged], flagged: true, plain: false, shape: true, ids: row.ids });
}, 300000);

it('STEP-BACK 2 (no list yet): an owner who never excluded a chat gets the list made, in the shape 1.0.24 reads, with the flagged chat only', async () => {
  const row = await stepBackRow(false);
  expect(row).toEqual({ setup: [200, 1, [], 'memory-step-back', true], excluded: [row.ids.flagged], flagged: true, plain: false, shape: true, ids: row.ids });
}, 300000);
