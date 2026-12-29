// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { waitForExit } from '../testing/cleanup.ts';
import { DATA_DIR } from '../config.ts';
import { writeInstallationArchive } from '../installation-archive.ts';
import { restoreInstallation } from '../installation-restore.ts';
import { Store, type Message } from '../store.ts';

let server: VerificationServer;
const asks = new Map<string, { threadId: string; id: string; messages: Message[] }>();
beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.FAKE_CLAUDE_PERM_TOOL = 'Bash';
    process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({command: 'printf example'});
  ` });
  const { secret } = await (await fetch(server.info.url + '/api/desktop-secret')).json() as { secret: string };
  async function api(path: string, body?: unknown, method = body ? 'POST' : 'GET') {
    const response = await fetch(server.info.url + '/api/' + path, { method,
      headers: { 'content-type': 'application/json', 'x-murage-surface': 'desktop', 'x-murage-surface-secret': secret },
      body: JSON.stringify(body) });
    expect(response.ok, path).toBe(true);
    return await response.json() as any;
  }
  for (const answered of ['allow', 'deny', 'Legacy', 'Expired']) {
    const { bot } = await api('bots', {});
    const { threadId } = bot;
    await api(`bots/${bot.id}`, { autoApprove: false, fullAccess: false, computer: 'off', browser: false, composio: false, autoReview: 'off' }, 'PATCH');
    await api(`bots/${bot.id}/messages`, { threadId, text: '__fixture_permission_tool__' });
    const messages = async () => (await api(`threads/${threadId}/messages`)).messages;
    let ask: any;
    await vi.waitFor(async () => {
      ask = (await messages()).find((m: any) => m.card?.tool === 'Bash' && m.card.requestHandle);
      expect(ask?.card.options).toEqual(['Allow', 'Deny']);
    }, { timeout: 20000 });
    if (answered === 'Expired') {
      // Graceful shutdown cancels the ask. Recovery expires it after a crash.
      await waitForExit(server.child, { signal: 'SIGKILL' });
      await server.restart();
    } else {
      const allow = answered === 'allow';
      const reply = await api(`threads/${threadId}/respond`, { requestHandle: ask.card.requestHandle, action: allow ? 'allow' : 'deny' });
      expect(reply.outcome).toBe(allow ? 'allowed-once' : 'rejected');
      await vi.waitFor(async () => {
        expect((await messages()).some((m: Message) => m.text === (allow ? 'permission: allowed' : 'permission: denied'))).toBe(true);
      }, { timeout: 15000 });
    }
    asks.set(answered, { threadId, id: ask.id, messages: [] });
  }
  await server.stop();
  const db = new DatabaseSync(join(server.info.dataDir, 'messages.db'));
  try {
    db.prepare("UPDATE messages SET json=json_set(json,'$.card.held',NULL,'$.card.approvalScope',NULL) WHERE id=?").run(asks.get('Legacy')!.id);
    for (const [answered, ask] of asks) {
      ask.messages = db.prepare('SELECT json FROM messages WHERE thread_id=? ORDER BY rowid').all(ask.threadId).map(row => JSON.parse(String(row.json)));
      const card = ask.messages.find(m => m.id === ask.id)!.card!;
      expect(card.answered).toBe(answered === 'Legacy' ? 'deny' : answered);
      if (answered === 'Legacy') expect(card).toMatchObject({ held: null, approvalScope: null });
    }
  } finally { db.close(); }
}, 120000);
afterAll(async () => { await server?.close(); });

it.each(['allow', 'deny', 'Expired'])('stores the %s engine answer without null card fields', answered => {
  const { messages, id } = asks.get(answered)!;
  const card = messages.find(m => m.id === id)!.card!;
  expect(Object.keys(card).filter(key => card[key as keyof typeof card] === null)).toEqual([]);
});

it('backs up engine answers and restores the entire open branch', async () => {
  const live = join(server.info.dataDir, 'messages.db');
  const before = readFileSync(live);
  const saved = await writeInstallationArchive(server.info.dataDir, join(dirname(DATA_DIR), 'answers.zip'));
  expect(readFileSync(live).equals(before)).toBe(true);
  expect.soft(saved.manifest.skipped?.filter(item => item.path.startsWith('messages.db/conversation')) ?? []).toEqual([]);
  await restoreInstallation(DATA_DIR, saved.path, saved.sha256);
  const store = new Store();
  for (const [answered, { threadId, id, messages }] of asks) {
    const branch = store.activePath(threadId);
    expect.soft(branch.map(m => m.id), answered).toEqual(messages.map(m => m.id));
    const card = messages.find(m => m.id === id)!.card!;
    expect.soft(branch.find(m => m.id === id)?.card, answered).toStrictEqual(Object.fromEntries(Object.entries(card).filter(([, value]) => value !== null)));
  }
});
