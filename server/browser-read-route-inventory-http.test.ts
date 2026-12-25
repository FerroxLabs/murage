import { expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { source, unfence } from './testing/browser-read-route.test.fixture.ts';
import { readFileSync } from 'node:fs';
import { beforeAll, afterAll, describe } from 'vitest';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
// @ts-expect-error The isolated replay harness is JavaScript test support.
import { browserFixtureSource, ProductClient } from '../scripts/web-read-replay/run.mjs';
// @ts-expect-error The isolated replay harness is JavaScript test support.
import { fakeEngineSetup } from '../scripts/web-read-replay/fake-engines.mjs';
// @ts-expect-error The isolated replay harness is JavaScript test support.
import { writeEvidence } from '../scripts/web-read-replay/evidence-fs.mjs';
import { withTurnSecrets } from './testing/fixture-dump.ts';
import { confirmedBrowserFields } from './testing/browser-choice.ts';

describe('isolated mounted HTTP browser and notice workflow', () => {
  let server: VerificationServer, site: Server, client: ProductClient, url: string;
  const evidence: Record<string, unknown> = {};
  beforeAll(async () => {
    site = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<div>${source}</div>`); });
    await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(site.address() as { port: number }).port}/sales`;
    const setup = fakeEngineSetup(resolve('.')) + browserFixtureSource() + `
      for (const [id, driver] of [['limited-kimi', 'kimiAgent'], ['limited-cursor', 'cursorAgent']]) {
        config.instances[id] = { driver, config: { cli: join(root, 'server/testing/fake-acp-cli.ts') }, environment: { ...base, FAKE_ACP_VERSION: id + ' 1.0.62' } };
      }
      writeFileSync(configPath, JSON.stringify(config));
    `;
    server = await launchVerificationServer(process.env, undefined, { instrumentationSource: setup });
    const { secret } = await (await fetch(server.info.url + '/api/desktop-secret')).json() as { secret: string };
    client = new ProductClient(server.info.url, { 'content-type': 'application/json', 'x-murage-surface': 'desktop', 'x-murage-surface-secret': secret }, server.info.dataDir);
    await client.connect(); evidence.fixture = server.info;
  }, 150000);
  afterAll(async () => {
    evidence.events = client?.events;
    await client?.disconnect(); await server?.close();
    if (server) writeEvidence(join(tmpdir(), 'browser-read-verification', 'http-server.log'), readFileSync(server.info.logPath));
    writeEvidence(join(tmpdir(), 'browser-read-verification', 'http-workflows.json'), JSON.stringify(evidence, null, 2));
    if (site) { site.closeAllConnections(); await new Promise<void>(done => site.close(() => done())); }
  }, 60000);
  it.each(['managed', 'cdp', 'guest'] as const)('T1-HTTP %s mounted route reconstructs 40000 units', async carrier => {
    // The token below is read from the fake Claude's launch dump, so the bot names that engine: a bot made without one starts on Fuigo when
    // Fuigo is ready, and the fake Fuigo writes no dump.
    const claude = (await client.api('GET', '/api/instances')).instances.find((i: any) => i.instanceId === 'verification');
    const bot = (await client.api('POST', '/api/bots', { name: `Reader ${carrier}`, modelSelection: { instanceId: 'verification', model: claude.models.default } })).bot;
    if (carrier !== 'managed') {
      const fields = carrier === 'cdp' ? { useMyChrome: true } : { browserProfile: 'guest' };
      const patch = await confirmedBrowserFields(server.info.url, client.headers, `/api/bots/${bot.id}`, fields);
      await client.api('PATCH', `/api/bots/${bot.id}`, patch);
    }
    try {
      await client.api('POST', `/api/bots/${bot.id}/messages`, { text: '__fixture_hold_authority__', threadId: bot.threadId });
      let token = '';
      await vi.waitFor(() => {
        const dump: any = withTurnSecrets(JSON.parse(readFileSync(server.fixtureDumpPath, 'utf8')));
        const env = dump.mcpConfig?.mcpServers?.browser?.env;
        expect(env?.MURAGE_BOT_ID).toBe(bot.id); token = env.MURAGE_CONTROL_TOKEN; expect(token).toBeTruthy();
      }, { timeout: 45000 });
      const rpc = async (name: string, args: object) => {
        const res = await fetch(server.info.url + '/api/internal/unified-browser', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ method: 'tools/call', params: { name, arguments: args } }) });
        const body = await res.json() as any; expect(res.status, JSON.stringify(body)).toBe(200); return body;
      };
      await rpc('agent_browser_open', { url });
      let page = (await rpc('agent_browser_read', { length: 4000 })).structuredContent;
      expect(page).toMatchObject({ total_length: 40000, eof: false, handle: expect.stringMatching(/^w-/) });
      const handle = page.handle, ranges = []; let text = '';
      for (let i = 0; i < 20; i++) {
        text += unfence(page.content); ranges.push({ handle: page.handle, offset: page.offset, next_offset: page.next_offset, total_length: page.total_length, eof: page.eof });
        if (page.eof) break; page = (await rpc('agent_browser_read', { handle, offset: page.next_offset, length: 4000 })).structuredContent;
      }
      expect(text).toBe(source);
      const trace = readFileSync(join(server.info.dataDir, 'browser-route-events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(trace.filter(row => row.kind === 'native-read')).toHaveLength(0);
      const routes = trace.filter(row => row.kind === 'route' && row.handle === handle);
      expect(routes).toHaveLength(10); expect(routes.every(row => row.route === 'unified')).toBe(true);
      evidence[carrier] = { ranges, trace, messages: await client.messages(bot.threadId) };
    } finally { evidence[carrier + "Messages"] = await client.messages(bot.threadId); await client.stop(bot); if (carrier === 'cdp') await client.api('PATCH', `/api/bots/${bot.id}`, await confirmedBrowserFields(server.info.url, client.headers, `/api/bots/${bot.id}`, { useMyChrome: false })); }
  }, 90000);
  it('T2-once writes one notice per thread and limited engine, never on prewarm', async () => {
    const instances = (await client.api('GET', '/api/instances')).instances;
    const engine = (id: string) => { const i = instances.find((i: any) => i.instanceId === id); return { instanceId: id, model: i.models.default }; };
    const bot = (await client.api('POST', '/api/bots', { name: 'Limited reader', modelSelection: engine('limited-kimi') })).bot;
    await client.api('POST', `/api/bots/${bot.id}/warm`, { threadId: bot.threadId });
    expect((await client.messages(bot.threadId)).filter((m: any) => m.tool?.name.startsWith('engine limit:'))).toHaveLength(0);
    for (let n = 0; n < 2; n++) await client.turn(bot, 'Fixture hello');
    let messages = await client.messages(bot.threadId);
    expect(messages.filter((m: any) => m.tool?.name === 'engine limit: web-read:kimiAgent')).toHaveLength(1);
    await client.api('PATCH', `/api/bots/${bot.id}`, { modelSelection: engine('limited-cursor') });
    await client.turn(bot, 'Fixture hello'); messages = await client.messages(bot.threadId);
    expect(messages.filter((m: any) => m.tool?.name === 'engine limit: web-read:cursorAgent')).toHaveLength(1);
    expect(messages.filter((m: any) => m.tool?.name === 'engine limit: web-read:kimiAgent')).toHaveLength(1);
    evidence.notices = messages;
  }, 120000);
});
