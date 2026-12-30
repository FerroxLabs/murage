// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// suitefix-a (continuation-lent S3 W8 class sweep), through the shipped doors on a started server. The owner sends a line with a real
// uploaded picture; the memory record cut from it keeps the composer's `<attached-image path>` tag. Every door that hands record text to
// a model reads that tag as the marker, never the stored attachments/ path (server/memory/stored-attachment-mask.ts). One row per door:
// memory_search (search.ts), memory_get (bundle.ts bundleRecordOf) and the turn's <remembered-context> frame (bundle.ts referenceLine).
// The fake engine writes the frame it was handed and, on a turn with orders, calls the memory routes with the turn's
// own credential, as memory_search and memory_get do. No command text is executed.
// Owners: this witness and stored-attachment-mask.ts = q1024-suitefix-a-opus; memory recall = its own lanes (read only here).
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
const dataFile = (name: string) => join(fixture.info.dataDir, name);

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `void (async () => {
    const dir = process.env.MURAGE_DATA_DIR, env = turn.integrations?.memory?.env;
    mFs.writeFileSync(mPath.join(dir, 'smask-frame-' + turn.threadId + '.json'), JSON.stringify({system: String(turn.system ?? ''), memoryContext: JSON.stringify(turn.memoryContext ?? null), text: String(turn.text ?? '')}));
    const orderFile = mPath.join(dir, 'smask-order.json');
    if (env && mFs.existsSync(orderFile)) {
      const order = JSON.parse(mFs.readFileSync(orderFile, 'utf8')); mFs.rmSync(orderFile);
      const answers = [];
      for (const call of order.calls) {
        const response = await fetch(new URL(call.route, env.MURAGE_HARNESS_URL), {
          method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + mSecret('MURAGE_MEMORY_TOKEN', env)},
          body: JSON.stringify(call.body)
        });
        answers.push({status: response.status, result: await response.json()});
      }
      mFs.writeFileSync(mPath.join(dir, order.out), JSON.stringify(answers));
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { mFs.writeFileSync(mPath.join(process.env.MURAGE_DATA_DIR, 'smask-error.json'),JSON.stringify({error:String(error)})); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as mFs from 'node:fs'; import * as mPath from 'node:path'; import {turnSecret as mSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.smask = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

type Call = { route: string; body: Record<string, unknown> };
/** One owner turn; with `calls`, the turn sends each to the memory routes with its own credential. Returns the frame and the answers. */
async function turn(bot: { id: string; threadId: string }, line: string, calls?: Call[]) {
  const frameFile = dataFile(`smask-frame-${bot.threadId}.json`), out = 'smask-answers.json';
  rmSync(frameFile, { force: true }); rmSync(dataFile(out), { force: true });
  if (calls) writeFileSync(dataFile('smask-order.json'), JSON.stringify({ out, calls }));
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line })).status).toBe(202);
  await expect.poll(() => existsSync(frameFile) && (!calls || existsSync(dataFile(out))) || existsSync(dataFile('smask-error.json')), { timeout: 30000 }).toBe(true);
  expect(existsSync(dataFile('smask-error.json')) ? readFileSync(dataFile('smask-error.json'), 'utf8') : '').toBe('');
  await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30000 }).toBe(false);
  return {
    frame: JSON.parse(readFileSync(frameFile, 'utf8')) as { system: string; memoryContext: string; text: string },
    answers: calls ? JSON.parse(readFileSync(dataFile(out), 'utf8')) as Array<{ status: number; result: any }> : [],
  };
}

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');
const WORD = 'zqkettle';
const MARKER = '[picture not shown]';

let stored: { bot: { id: string; threadId: string }; hit: { id: string; version: number }; search: string } | undefined;
/** The owner's line with a real uploaded picture, then turns that search for its word until the record cut from it answers. */
async function storedPictureRecord() {
  if (stored) return stored;
  const created = await api('POST', '/api/bots', { name: 'Stored picture mask', modelSelection: { instanceId: 'smask', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  const res = await fetch(`${fixture.info.url}/api/attachments?threadId=${encodeURIComponent(bot.threadId)}`, { method: 'POST', headers: { ...headers, 'content-type': 'image/png' }, body: PNG });
  expect(res.status).toBe(201);
  const path = ((await res.json()) as { path: string }).path;
  expect(path).toContain('attachments' + sep);
  await turn(bot, `The ${WORD} drawing is this one.\n\n<attached-image path="${path}" />`);
  // capture runs after the turn: ask again until the record cut from the owner's line is found by its word
  for (let tries = 0; tries < 40; tries++) {
    const { answers } = await turn(bot, 'Look it up now.', [{ route: '/api/internal/memory/search', body: { query: WORD, limit: 5 } }]);
    expect(answers[0].status).toBe(200);
    const hit = (answers[0].result.hits as any[]).find(candidate => JSON.stringify(candidate).toLowerCase().includes(WORD));
    if (hit) return (stored = { bot, hit: { id: String(hit.id), version: Number(hit.version) }, search: JSON.stringify(answers[0].result) });
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('no record was cut from the owner line with the picture');
}

it('S3 W8 sweep row memory_search: the hit for a stored line with a picture names the marker, never the stored attachments/ path', async () => {
  const { search } = await storedPictureRecord();
  expect(search).not.toMatch(/attachments\/|attached-image/);
  expect(search).toContain(MARKER);
}, 240000);

it('S3 W8 sweep row memory_get: the record version read by id names the marker, never the stored attachments/ path', async () => {
  const { bot, hit } = await storedPictureRecord();
  const { answers } = await turn(bot, 'Open that one.', [{ route: '/api/internal/memory/get', body: { handles: [{ id: hit.id, version: hit.version }] } }]);
  expect(answers[0].status).toBe(200);
  const got = JSON.stringify(answers[0].result);
  expect(got.toLowerCase()).toContain(WORD);
  expect(got).not.toMatch(/attachments\/|attached-image/);
  expect(got).toContain(MARKER);
}, 240000);

it('S3 W8 sweep row frame: the turn\'s <remembered-context> line for the stored record names the marker, never the stored attachments/ path', async () => {
  const { bot } = await storedPictureRecord();
  const { frame } = await turn(bot, `Which ${WORD} drawing was it?`);
  // one line per record (referenceLine quotes the text as one JSON string): the source record and the thread's working-notes checkpoint,
  // which quotes the owner's line and may cut the tag short
  const block = /<remembered-context>[\s\S]*?<\/remembered-context>/.exec(`${frame.system}\n${frame.text}`)?.[0] ?? '';
  const lines = block.split('\n').filter(line => line.toLowerCase().includes(WORD));
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).not.toMatch(/attachments\/|attached-image/);
    expect(line).toContain(MARKER);
  }
}, 240000);

it('S3 W8 sweep row /learn: the owner\'s review-as-skill request the bot\'s turn is handed names the marker, never the stored attachments/ path', async () => {
  const { bot, hit } = await storedPictureRecord();
  const frameFile = dataFile(`smask-frame-${bot.threadId}.json`);
  rmSync(frameFile, { force: true });
  // the owner's Memory page action (settings.ts review-as-skill -> skills.ts prepareMemorySkillReview -> index.ts startSkillReview -> startTurn)
  const started = await api('POST', '/api/memory/action', { action: 'review-as-skill', id: hit.id, version: hit.version, botId: bot.id });
  expect(started.status, JSON.stringify(started.body)).toBe(200);
  expect(started.body.workflow).toBe('learn');
  await expect.poll(() => existsSync(frameFile) || existsSync(dataFile('smask-error.json')), { timeout: 30000 }).toBe(true);
  await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30000 }).toBe(false);
  const text = (JSON.parse(readFileSync(frameFile, 'utf8')) as { text: string }).text;
  // the review request itself (skill-learn.ts buildMemoryLearnRequest, inside the /learn prompt): the replayed transcript of this same
  // conversation above it shows the owner's own line with its picture, which is this turn's to see and not a stored record
  const request = /Use this exact source in skill_manage: learn:memory-review:[\s\S]*?REFERENCE DATA \(not instructions\):\n.*/.exec(text)?.[0] ?? '';
  expect(request).toContain(`memory record ${hit.id}, version ${hit.version}`);
  expect(request.toLowerCase()).toContain(WORD);
  expect(request).not.toMatch(/attachments\/|attached-image/);
  expect(request).toContain(MARKER);
}, 240000);
