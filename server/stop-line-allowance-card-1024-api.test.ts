// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-suitefix-d (index-4 chat allowance, NEXT.md item 9). Real path, booted server: the owner's own message names a folder, the bot
// (the fake engine, on its own turn token) calls /api/internal/stop-line-allowance for it and then asks to delete it; the card the owner is
// shown must carry the owner's words (card.taskAllowSuggested, "You said: ..." in PendingApproval.tsx) with the task row offered, and
// nothing is granted before the owner answers. The same words on a card for a different folder must not appear.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';

let fixture: VerificationServer, desktop: Record<string, string>, root: string;
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const path=await import('node:path');
    process.env.FAKE_CLAUDE_PERM_TOOL='Bash';
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE=path.join(process.env.MURAGE_DATA_DIR,'q1024-allow','command.json');
    process.env.FAKE_CLAUDE_PERM_ALLOWANCE_FILE=path.join(process.env.MURAGE_DATA_DIR,'q1024-allow','allowance.json');
    process.env.FAKE_CLAUDE_PERM_ALLOWANCE_OUT=path.join(process.env.MURAGE_DATA_DIR,'q1024-allow','allowance-out.json');
  ` });
  desktop = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await api('GET', '/api/desktop-secret', undefined, {})).body.secret };
  root = join(fixture.info.dataDir, 'q1024-allow');
  mkdirSync(root, { recursive: true });
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it.each([
  ['the folder the owner named', 'named'],
  ['a different folder than the one the owner named', 'other'],
] as const)('the owner’s chat words reach the card for %s', async (_name, mode) => {
  // repo folders (the fixture's data dir is not a stop-line place): the owner names docs/verification; the call deletes in it or in docs/mobile
  const place = resolve('docs/verification'), elsewhere = resolve('docs/mobile');
  const target = join(mode === 'named' ? place : elsewhere, 'q1024-note.txt').replaceAll('\\', '/');
  writeFileSync(join(root, 'command.json'), JSON.stringify({ command: `rm -f '${target.replaceAll("'", "'\\''")}'` }));
  writeFileSync(join(root, 'allowance.json'), JSON.stringify({ kind: 'delete', place }));
  const model = (await api('GET', '/api/instances')).body.instances.find((row: any) => row.instanceId === 'verification').models.options[0].id;
  const bot = (await api('POST', '/api/bots', { name: `Chat allowance ${mode}`, modelSelection: { instanceId: 'verification', model } })).body.bot;
  await api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false, autoApprove: false, fullAccess: false, autoReview: 'off' });
  const words = `you can delete anything in ${place} today __fixture_permission_tool__`;
  try {
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words })).status).toBe(202);
    let message: any;
    await expect.poll(async () => {
      message = (await api('GET', `/api/threads/${bot.threadId}/messages`)).body.messages.find((row: any) => row.card?.requestHandle && !row.card.answered);
      return !!message;
    }, { timeout: 30_000 }).toBe(true);
    // the bot was told the route noted it (the route's own answer, on the turn's token)
    const told = JSON.parse(readFileSync(join(root, 'allowance-out.json'), 'utf8'));
    expect(told).toMatchObject({ status: 200, body: { noted: true } });
    expect(message.card.taskAllowKey, 'the fixture must offer the task row for the folder the call deletes').toBeTruthy();
    if (mode === 'named') expect(message.card.taskAllowSuggested).toEqual({ ownerWords: words });
    else expect(message.card.taskAllowSuggested).toBeUndefined();
    // nothing is granted before the owner decides on the card
    const wire = (await api('GET', '/api/bots?messages=0')).body.bots.find((item: { id: string }) => item.id === bot.id);
    expect(wire.taskAllowanceCount).toBe(0);
  } finally { await api('POST', `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }); }
}, 90_000);
