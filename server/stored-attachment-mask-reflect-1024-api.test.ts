// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// suitefix-a (continuation-lent S3 W8 class sweep), the reflection door on a started server. A bot's commitment row that holds a stored
// `<attached-image path>` tag (a real uploaded picture's path) reaches the reflection request as one of its `current` rows
// (pip-reflect.ts currentLivedRows -> buildEnvelope), and `current` is kept even when older sources are dropped for budget (fitSnapshot).
// The request reads the tag as the marker, never the stored attachments/ path (server/memory/stored-attachment-mask.ts).
// The engine is the shipped openai-compat driver aimed at a chat-completions server on loopback inside this test: the reflection request
// is the real HTTP body the driver sends (http-text-only.ts). The server clock is moved forward so the owner's turn is old enough to reflect
// on (REFLECTABLE_AGE_MS); nothing else is injected.
// Owners: this witness and stored-attachment-mask.ts = q1024-suitefix-a-opus; reflection (pip-reflect.ts) = its own lanes (read only here).
import { createServer, type Server } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
let provider: Server;
/** Every chat-completions body the engine sent that asked for the reflection schema. */
const reflections: any[] = [];
const MODEL = 'fixture-model';

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

beforeAll(async () => {
  provider = createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url?.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: MODEL }] })); return; }
      const body = raw ? JSON.parse(raw) : {};
      if (body.response_format?.json_schema?.name === 'pip_reflection') {
        reflections.push(body);
        const content = JSON.stringify({ proposals: [], stance: [], episode: null });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Noted.' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Noted.' } }] }));
    });
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  const port = (provider.address() as { port: number }).port;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    // The server clock moves forward by the minutes written in clock-skew (read every 50 ms), as memflush-precompact-1024-api.test.ts does.
    const realNow = Date.now.bind(Date), skewFile = path.join(process.env.MURAGE_DATA_DIR, 'clock-skew');
    let skew = 0; setInterval(() => { try { skew = Number(fs.readFileSync(skewFile, 'utf8')) * 60_000 || 0; } catch {} }, 50).unref();
    Date.now = () => realNow() + skew;
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.reflx = {driver:'openai-compat',config:{url:${JSON.stringify(`http://127.0.0.1:${port}/v1`)},model:${JSON.stringify(MODEL)},apiKeyEnv:'SMASK_REFLECT_KEY'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); await new Promise(resolve => provider?.close(resolve)); });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=', 'base64');
const WORD = 'zqlantern';
const MARKER = '[picture not shown]';

it('S3 W8 sweep row reflection: a current commitment holding a stored picture tag reaches the reflection request as the marker, never the stored attachments/ path', async () => {
  expect((await api('GET', '/api/memory/status')).body.mode).toMatch(/^(capture|active)$/);
  const created = await api('POST', '/api/bots', { name: 'Reflect mask', modelSelection: { instanceId: 'reflx', model: MODEL } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  const upload = await fetch(`${fixture.info.url}/api/attachments?threadId=${encodeURIComponent(bot.threadId)}`, { method: 'POST', headers: { ...headers, 'content-type': 'image/png' }, body: PNG });
  expect(upload.status).toBe(201);
  const path = ((await upload.json()) as { path: string }).path;
  expect(path).toContain('attachments' + sep);
  // the bot's commitment row, through the owner's Continuity route (identity.ts writeBotIdentity), holding the composer's tag for the picture
  const wrote = await api('POST', '/api/memory/action', { action: 'identity-write', botId: bot.id, kind: 'commitment', key: 'drawing', expectedVersion: 0,
    text: `I will keep the ${WORD} drawing on the shelf <attached-image path="${path}" />`, basis: 'owner-fact', audience: 'owner-private' });
  expect(wrote.status, JSON.stringify(wrote.body)).toBe(200);
  expect((await api('PATCH', `/api/bots/${bot.id}`, { continuity: true })).status).toBe(200);
  expect((await api('PATCH', `/api/bots/${bot.id}`, { continuity: true, continuityOptions: { reflect: true } })).status).toBe(200);
  // an owner turn after the switch, then the clock moves past REFLECTABLE_AGE_MS so the thread is settled and the run picks it
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Please keep your answers short from now on.' })).status).toBe(202);
  await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30000 }).toBe(false);
  writeFileSync(join(fixture.info.dataDir, 'clock-skew'), '45');
  // the owner's Continuity card reads the reflection status meanwhile (settings.ts pip-reflect-status), as the desktop does while it is open
  for (let i = 0; i < 48 && !reflections.length; i++) {
    await new Promise(resolve => setTimeout(resolve, 5000));
    expect((await api('POST', '/api/memory/action', { action: 'pip-reflect-status', botId: bot.id })).status).toBe(200);
  }
  expect(reflections.length).toBeGreaterThan(0);
  const carrier = (reflections[0].messages as Array<{ content: unknown }>).map(message => String(message.content)).find(content => content.includes('"current":'));
  const envelope = JSON.parse(carrier ?? '{"current":[]}') as { current: Array<{ kind: string; text: string }> };
  const row = envelope.current.find(item => item.text.toLowerCase().includes(WORD));
  expect(row?.kind).toBe('commitment');
  expect(row!.text).not.toMatch(/attachments\/|attached-image/);
  expect(row!.text).toContain(MARKER);
}, 300000);
