// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-memhonest (GAPCHECK rows 8b, 14, PEERS pick 1), through the shipped doors on a started server. The fake engine writes the
// frame it was handed (system, memory context, text, whether the memory tools were mounted) for every turn, and on a turn with an
// order it calls POST /api/internal/memory/save with the turn's own memory credential, as memory_save does, and records the answer.
// No command text is executed.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  return { status: response.status, body: await response.json() as any };
}
const dataFile = (name: string) => join(fixture.info.dataDir, name);

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `void (async () => {
    const dir = process.env.MURAGE_DATA_DIR, env = turn.integrations?.memory?.env;
    hFs.writeFileSync(hPath.join(dir, 'memhonest-frame-' + turn.threadId + '.json'), JSON.stringify({system: String(turn.system ?? ''), memoryContext: JSON.stringify(turn.memoryContext ?? null), text: String(turn.text ?? ''), memory: Boolean(env)}));
    const orderFile = hPath.join(dir, 'memhonest-order.json');
    let reply = 'Hello from late';
    if (env && hFs.existsSync(orderFile)) {
      const order = JSON.parse(hFs.readFileSync(orderFile, 'utf8')); hFs.rmSync(orderFile);
      const response = await fetch(new URL('/api/internal/memory/save', env.MURAGE_HARNESS_URL), {
        method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + hSecret('MURAGE_MEMORY_TOKEN', env)},
        body: JSON.stringify(order.body)
      });
      hFs.writeFileSync(hPath.join(dir, order.out), JSON.stringify({status:response.status, result: await response.json()}));
      reply = 'save HTTP ' + response.status;
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:reply,threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { hFs.writeFileSync(hPath.join(process.env.MURAGE_DATA_DIR, 'memhonest-error.json'),JSON.stringify({error:String(error)})); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      // W5b: a turn recall whose query carries the marker throws, as a failed search does
      if (url.endsWith('/memory/search.ts')) { const source = fs.readFileSync(new URL(url),'utf8'), head = 'export async function searchMemory(';
        if (source.split(head).length !== 2) throw Error('search fixture anchor changed');
        return {format:'module-typescript',shortCircuit:true,source:source.replace(head,'async function searchMemoryFixtureInner(') +
          "\\nexport async function searchMemory(...args: Parameters<typeof searchMemoryFixtureInner>) { if (String(args[0]).includes('mhon-recall-throws')) throw new Error('fixture recall failure'); return searchMemoryFixtureInner(...args); }\\n"}; }
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as hFs from 'node:fs'; import * as hPath from 'node:path'; import {turnSecret as hSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.mhon = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    cfg.instances.mhonbare = {driver:'fakeLateTerminal',environment:{}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

/** A new bot at the level a fresh install gives it (nothing raised). */
async function newBot(name: string, instanceId = 'mhon') {
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId, model: 'late-1' } });
  expect(created.status).toBe(201);
  return created.body.bot as { id: string; threadId: string };
}
/** One owner turn; with `save`, the turn's one memory_save sends that body. Returns the frame the engine got and the save answer. */
async function turn(bot: { id: string; threadId: string }, line: string, save?: Record<string, unknown>, out = 'memhonest-save.json') {
  const frameFile = dataFile(`memhonest-frame-${bot.threadId}.json`);
  rmSync(frameFile, { force: true }); rmSync(dataFile(out), { force: true });
  if (save) writeFileSync(dataFile('memhonest-order.json'), JSON.stringify({ out, body: save }));
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line })).status).toBe(202);
  await expect.poll(() => existsSync(frameFile) && (!save || existsSync(dataFile(out))) || existsSync(dataFile('memhonest-error.json')), { timeout: 30000 }).toBe(true);
  expect(existsSync(dataFile('memhonest-error.json')) ? readFileSync(dataFile('memhonest-error.json'), 'utf8') : '').toBe('');
  return {
    frame: JSON.parse(readFileSync(frameFile, 'utf8')) as { system: string; memoryContext: string; text: string; memory: boolean },
    saved: save ? JSON.parse(readFileSync(dataFile(out), 'utf8')) as { status: number; result: Record<string, unknown> } : undefined,
  };
}

const LINE = 'The fixture keeps its spare keys in the blue tin.';

it('W1 (8b, PEERS 1) "remember" saved with the owner\'s exact words and no claimType is active now, with a Remembered (Undo) chip', async () => {
  const bot = await newBot('Memhonest exact');
  const first = await turn(bot, `Remember this: ${LINE}`, { text: LINE, evidence: [{ quote: LINE }], idempotencyKey: 'mhon-exact' });
  expect(first.frame.memory).toBe(true);
  expect(first.saved!.status).toBe(200);
  expect(first.saved!.result.state).toBe('active');
  const chips = await api('GET', `/api/bots/${bot.id}/lessons?threadId=${encodeURIComponent(bot.threadId)}`);
  expect(chips.status).toBe(200);
  expect(JSON.stringify(chips.body)).toContain(String(first.saved!.result.candidateId));
  // NOT asserted here: "used next turn" and Undo. The thread's own working-notes checkpoint already carries the owner's line into
  // <remembered-context> on the base too, so a text check cannot tell the saved record from it (open item, NEXT.md).
}, 120000);

it('W2 (8b, 14) a paraphrased save is not answered as saved: the note opens "NOT saved yet" and asks for the owner\'s exact words', async () => {
  const bot = await newBot('Memhonest paraphrase');
  const first = await turn(bot, `Remember this: ${LINE}`, { text: 'Spare keys: blue tin.', evidence: [{ quote: LINE }], idempotencyKey: 'mhon-para' });
  expect(first.saved!.status).toBe(200);
  expect(first.saved!.result.state).toBe('candidate');
  expect(String(first.saved!.result.note)).toMatch(/^NOT saved yet: waiting for your OK\./);
  expect(String(first.saved!.result.note)).toContain("owner's exact words");
}, 120000);

// W3 (8b: "remember" -> memory_save with the exact words, claimType described) is in server/drivers/memory-proxy.test.ts, on the spawned proxy's tools/list.
it('W4 (14) on a turn with no memory mount the bot is told it cannot save memory this turn and to say so', async () => {
  const bot = await newBot('Memhonest bare', 'mhonbare');
  const { frame } = await turn(bot, 'Hello there.');
  expect(frame.memory).toBe(false);
  expect(frame.system).toMatch(/saving to memory \(if the owner asks you to remember something, say you cannot save it this turn\)/);
}, 120000);

it('W5 (13) after an owner turn /api/memory/status carries how that recall went (helper answered or words only, cut or empty)', async () => {
  const bot = await newBot('Memhonest status');
  const before = Date.now();
  await turn(bot, 'Where does the fixture keep its spare keys?');
  const status = await api('GET', '/api/memory/status');
  expect(status.status).toBe(200);
  const last = status.body.semantic?.lastRecall;
  expect(last).toMatchObject({ smart: expect.any(Boolean), hits: expect.any(Number) });
  expect(last.at).toBeGreaterThanOrEqual(before);
  expect([null, 'partial', 'unavailable']).toContain(last.cut);
}, 120000);

it('W5b (13) a turn recall that throws leaves the status saying the last recall found nothing, never a stale ready', async () => {
  const bot = await newBot('Memhonest throw');
  const before = Date.now();
  await turn(bot, 'Where are the spare keys? mhon-recall-throws');
  const last = (await api('GET', '/api/memory/status')).body.semantic?.lastRecall;
  expect(last?.at ?? 0).toBeGreaterThanOrEqual(before);
  expect(last).toMatchObject({ smart: false, hits: 0, cut: 'unavailable' });
}, 120000);
