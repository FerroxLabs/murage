// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
const project = '/api/internal/project/brief-update';
const forget = '/api/internal/memory/forget';

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}

async function startFixture(core: boolean) {
  const reply = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const toolCall = `void (async () => {
    const path = filePath.join(process.env.MURAGE_DATA_DIR, 'own-tool-call.json');
    const { route, mount, credential, body, mark, ownKey } = JSON.parse(fs.readFileSync(path, 'utf8'));
    const env = turn.integrations?.[mount]?.env;
    if (!env) throw Error('fixture tool mount missing');
    if (mark) marks.markTurnOutside(turn.threadId, mark);
    const recordedMark = marks.turnOutsideRead(turn.threadId);
    if (body.sourceMessageIds === 'project') {
      const read = await fetch(new URL('/api/internal/project/read-messages', env.MURAGE_HARNESS_URL), {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + turnSecret(credential, env) }, body: JSON.stringify({ limit: 5 })
      });
      body.sourceMessageIds = ((await read.json()).messages ?? []).map(message => message.id);
    }
    const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + turnSecret(credential, env) }, body: JSON.stringify(body)
    });
    const result = await response.json();
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
    fs.writeFileSync(path + '.reply', JSON.stringify({status:response.status, result, mark:recordedMark, ownWritten: ownKey ? marks.ownWritten(ownKey) : null}));
    fs.renameSync(path + '.reply', path + '.result');
  })().catch(error => fs.writeFileSync(filePath.join(process.env.MURAGE_DATA_DIR, 'own-tool-call.json.result'), JSON.stringify({fixtureError:String(error)}))); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    process.env.MURAGE_MEMCORE = ${core ? "'1'" : "'0'"};
    process.env.FAKE_TELEGRAM_DIR = path.join(process.env.MURAGE_DATA_DIR, 'telegram');
    fs.mkdirSync(process.env.FAKE_TELEGRAM_DIR);
    await import(${JSON.stringify(new URL("./testing/telegram-fetch-preload.mjs", import.meta.url).href)});
    const { registerHooks } = await import('node:module');
    registerHooks({load(url, context, next) {
      const patch = (anchor, replacement, prefix = '') => {
        const source = fs.readFileSync(new URL(url), 'utf8');
        if (!source.includes(anchor)) throw Error('unread own-tool fixture anchor changed');
        return {format:'module-typescript',shortCircuit:true,source:prefix + source.replaceAll(anchor, replacement)};
      };
      if (url.endsWith('/decision/implementation.ts')) {
        const anchor = 'export function readTurnPolicy(identity:T.TurnIdentity):T.TurnPolicy|undefined{';
        // Make the policy read lose its provenance reader. Admission and the route still read the real turn identity.
        return patch(anchor, anchor + ' const saved=reader;reader=undefined;try{return readPolicyWithoutReader(identity);}finally{reader=saved;} } function readPolicyWithoutReader(identity:T.TurnIdentity):T.TurnPolicy|undefined{');
      }
      if (url.endsWith('/email/external-marks.ts')) return patch('COVERED_DRIVERS.has(driverKind)', '(driverKind === "fakeLateTerminal" || COVERED_DRIVERS.has(driverKind))');
      if (url.endsWith('/fake-late-terminal-driver.ts')) return patch(${JSON.stringify(reply)}, ${JSON.stringify(toolCall)},
        "import * as fs from 'node:fs'; import * as filePath from 'node:path'; import * as marks from '../email/external-marks.ts'; import {turnSecret} from '../turn-credential.ts';\\n");
      return next(url, context);
    }});
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.instances.unreadTools = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}

async function bot(name: string) {
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'unreadTools', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  return bot;
}

async function tool(route: string, body: unknown, mark: 'memory' | 'web page' | null, send: () => Promise<void>, ownKey?: string) {
  const path = join(fixture.info.dataDir, 'own-tool-call.json');
  const memory = route === forget;
  const resultPath = path + '.result';
  writeFileSync(resultPath, '');
  writeFileSync(path, JSON.stringify({ route, body, mark, ownKey, mount: memory ? 'memory' : 'agents', credential: memory ? 'MURAGE_MEMORY_TOKEN' : 'MURAGE_COMMS_TOKEN' }));
  await send();
  await expect.poll(() => readFileSync(resultPath, 'utf8').length, { timeout: 30000 }).toBeGreaterThan(0);
  const result = JSON.parse(readFileSync(resultPath, 'utf8'));
  expect(result.fixtureError).toBeUndefined();
  if (mark) expect(result.mark).toBe(mark);
  return result;
}

async function ownerSend(bot: { id: string; threadId: string }, text: string) {
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
}

describe('owner direct tools', () => {
  beforeAll(() => startFixture(true), 120000);
  afterAll(async () => { await fixture?.close(); });

  it('records the outside-write key of an admitted owner write, so a later turn in another conversation starts marked', async () => {
    const b = await bot('Prompt block fixture');
    // A second conversation of the same bot: no session carry from the marked turn reaches it.
    const sibling = (await api('POST', `/api/bots/${b.id}/tasks`, { title: 'Second thread' })).body.task as { threadId: string };
    expect(sibling?.threadId).toBeTruthy();
    const written = await tool('/api/internal/image-prompt-blocks', { name: 'palette', text: 'Paint the frame amber.' }, 'web page', () => ownerSend(b, 'Save the palette.'), `bot:${b.id}`);
    expect(written).toMatchObject({ status: 201, result: { name: 'palette' } });
    const next = await tool('/api/internal/image-prompt-blocks', { name: 'shade', text: 'Paint the frame teal.' }, null, () => ownerSend({ id: b.id, threadId: sibling.threadId }, 'Save the shade.'));
    expect(next.status).toBe(201);
    expect(next.mark).toBe('earlier turn');
    expect(written.ownWritten).toBe(true);
  }, 60000);

  it('takes a marked owner project call past the outside-write gate to project authorization', async () => {
    const b = await bot('Project fixture');
    const result = await tool(project, { text: 'Write the project brief.' }, 'web page', () => ownerSend(b, 'Update the project brief.'));
    expect(result).toMatchObject({ status: 403, result: { error: 'Project tools are not available in this conversation.' } });
  }, 60000);

  it('applies a marked owner project brief update on a live project request and records the project key', async () => {
    const lead = await bot('Project lead fixture'), member = await bot('Project member fixture');
    const created = await api('POST', '/api/groups', { name: 'Brief fixture', memberIds: [lead.id, member.id], setup: { bulletin: 'Plain words.', defaultResponder: { kind: 'member', botId: lead.id } }, channelProject: { goal: 'Ship the fixture' } });
    const group = created.body.group as { id: string };
    expect(group?.id, JSON.stringify(created.body)).toBeTruthy();
    const result = await tool(project, { decision: 'Ship the fixture by Friday.', sourceMessageIds: 'project' }, 'web page',
      async () => { expect((await api('POST', `/api/groups/${group.id}/messages`, { text: 'Update the project brief.' })).status).toBe(202); }, `project:${group.id}`);
    expect(result.status, JSON.stringify(result.result)).toBe(200);
    expect(result.ownWritten).toBe(true);
  }, 60000);

  it('forgets a fixture note from a marked owner turn that only recalled memory', async () => {
    const b = await bot('Forget fixture');
    const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'own-tools-fixture-note', text: 'The fixture keeps saffron kites.' });
    expect(kept.status).toBe(200);
    const noteIds = [kept.body.note.noteId];
    const result = await tool(forget, { noteIds }, 'memory', () => ownerSend(b, 'Forget that I keep saffron kites.'));
    expect(result).toMatchObject({ status: 200, result: { notes: 1 } });
    const listed = await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 });
    expect(listed.status).toBe(200);
    expect(listed.body.notes.map((note: { noteId: string }) => note.noteId)).not.toContain(noteIds[0]);
  }, 60000);

  it('keeps the dedicated outside-content refusal for Forget', async () => {
    const b = await bot('Outside fixture');
    const result = await tool(forget, { words: ['saffron kites'] }, 'web page', () => ownerSend(b, 'Forget the kite colour.'));
    expect(result).toMatchObject({ status: 403, result: { error: 'MEMORY_FORGET_OUTSIDE_TURN' } });
  }, 60000);
});

describe('guest channel tools', () => {
  beforeAll(() => startFixture(false), 120000);
  afterAll(async () => { await fixture?.close(); });

  it('refuses Forget from a marked guest channel turn with an unreadable level', async () => {
    const b = await bot('Channel fixture');
    expect((await api('PATCH', `/api/bots/${b.id}`, { chiefOfStaff: true, chiefScope: 'workspace' })).status).toBe(200);
    expect((await api('PATCH', '/api/config', { telegram: { botToken: `123:${'a'.repeat(35)}` } })).status).toBe(200);
    const pair = await api('POST', '/api/telegram/pair', { targetBotId: b.id });
    expect(pair.status).toBe(200);
    const dir = join(fixture.info.dataDir, 'telegram');
    const updates: unknown[] = [];
    const arrive = (id: number, text: string) => {
      updates.push({ update_id: id, message: { message_id: id, date: 1700000000 + id, text, from: { id: 777, is_bot: false }, chat: { id: 777, type: 'private' } } });
      writeFileSync(join(dir, 'staged.json'), JSON.stringify(updates));
      renameSync(join(dir, 'staged.json'), join(dir, 'updates.json'));
    };
    arrive(1, '/pair ' + pair.body.code);
    await expect.poll(async () => (await api('GET', '/api/telegram/status')).body.paired, { timeout: 15000 }).toBe(true);
    const who = (await api('POST', '/api/memory/action', { action: 'humans' })).body.bindings.find((binding: { active: boolean; origin: { platform: string; userId: string } }) =>
      binding.active && binding.origin.platform === 'telegram' && binding.origin.userId === '777');
    expect(who).toBeDefined();
    const linked = await api('POST', '/api/memory/action', { action: 'human-link', bindingId: who.id, expectedRevision: who.revision, as: 'person' });
    expect(linked.status, linked.body.code ?? linked.body.error).toBe(200);
    const result = await tool(forget, { words: ['saffron kites'] }, 'web page', async () => { arrive(2, 'Forget the kite colour.'); });
    expect(result).toMatchObject({ status: 403, result: { error: expect.stringMatching(/^MEMORY_FORGET_OWNER_ONLY\b/) } });
  }, 60000);
});
