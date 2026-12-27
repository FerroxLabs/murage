// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.24 memremove-b R4 + R5 (MAIN-RULING simplify, SIMPLIFY.md R4/R5; FABLE b189cc0b26 H-a/H-b, OPUS b189cc0b26 H1/H2), on a started server
// through the shipped doors: POST /api/bots/:id/messages (the owner's turn and its automatic recall), the bot's memory_search route
// (/api/internal/memory/search, what the mounted memory proxy forwards) and GET /api/memory/status.
// The memory helper is the real forked helper with the real index, eligibility and answerQuery. Only its model is replaced: the container
// ships no local embedding model, so a hook loaded into the helper process (node --import, added to the helper's own fork) answers
// vectors from a fixed word-to-meaning table. Fixture words share no word with the query, only a meaning.
// R4: the owner's turn recall gets the tool's one deadline, so a helper that answers in 600 ms still puts a meaning-only match in the
//     turn's memory. Before, the turn tier cut the meaning search at 150 ms and the turn got words only (none match).
// R5: a store larger than the helper's scan (the scan knobs worker-query.ts scanLimits and eligibility.ts eligibleLimits, set to one record
//     per chunk by the same hook) pages: memory_search answers partial with the note and missed, the log says outcome=partial, and the
//     owner turn's recall is reported on the status as cut "partial". Before, a paged answer was labelled full and the status cut was null.
// q1024-suitefix-c (three stale premises, each from a later ruling, none loosened):
//  (a) MAIN-RULING 2026-11-28T17:46:44Z row 1 option Z: the owner's own saves the index has not taken yet ride every answer, so a turn that
//      carries the saved line no longer shows the meaning index holds it. The setup control now waits for a hit the meaning search scored
//      (a similarity on the bot's memory_search answer), which is what R4 and R5 need.
//  (b) capture is foreground (io-budget.ts CAPTURE_FOREGROUND_SLICE_BYTES): the owner's own lines of this chat are records within the test,
//      so a later turn's recall carries "run the search tool" by words. The fake engine now reads the turn's own message (its last line).
//  (c) MAIN DESIGN RULING 2026-11-28T11:20Z (BM25 primary; unit twins memory/memremove-b-paged-partial-1024.test.ts R5 / "R5 BM25",
//      memory/memrecall-bm25-primary-1024.test.ts W3/W4): a paged or late meaning search marks the answer only when the word index did not
//      answer. R5 and R5b keep every assertion they had with the word index not answering (the server blocks its index reader while the
//      "noindex" flag file exists, as the unit twins do), and each gains the BM25 row: with the word index answering the answer is full.
// No command text is executed.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
let bot: { id: string; threadId: string };
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
const RESULTS = 'memremove-b-meaning-results.jsonl';
const flag = (name: string) => join(fixture.info.dataDir, `memremove-b-${name}`);
const resultsPath = () => join(fixture.info.dataDir, RESULTS);
const results = (): Array<Record<string, any>> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
/** The queries: no word in common with either saved line (fixture words below), the same meaning as both. Each row asks its own
 *  words, so no row is answered from the search cache of another. */
const QUERY = 'colour of account books';
const SLOW_QUERY = 'hue of bookkeeping';
const slowEmbeds = () => existsSync(flag('slow-embeds')) ? readFileSync(flag('slow-embeds'), 'utf8').length : 0;

// Runs inside the helper process. The word-to-meaning table puts the query's words and the saved words on the same two axes; every
// other word gets its own faint axis, so a word shared by nothing never decides a match.
const HELPER_HOOK = `
import {registerHooks} from 'node:module'; import fs from 'node:fs'; import path from 'node:path';
const on = name => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-b-' + name));
globalThis.__memremovePaged = () => on('paged');
const MEANING = {ledgers:0, journals:0, account:0, books:0, bookkeeping:0, green:1, blue:1, colour:1, hue:1};
globalThis.__memremoveEmbed = async (texts, dims) => {
  // each model call made to wait 600 ms is counted as it starts, where the test can read it (a cached answer never asks the helper)
  if (on('stall')) await new Promise(resolve => setTimeout(resolve, 3000));
  if (on('slow') && texts.some(text => String(text).includes(${JSON.stringify(SLOW_QUERY)}))) { fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-b-slow-embeds'), 'x'); await new Promise(resolve => setTimeout(resolve, 600)); }
  return texts.map(text => {
    const v = new Array(dims).fill(0);
    for (const word of String(text).toLowerCase().match(/[a-z]+/g) ?? []) {
      if (MEANING[word] !== undefined) v[MEANING[word]] += 1;
      else { let h = 0; for (const c of word) h = (h * 31 + c.charCodeAt(0)) >>> 0; v[8 + h % (dims - 8)] += 0.05; }
    }
    const n = Math.hypot(...v) || 1; return v.map(x => x / n);
  });
};
const swap = (source, from, to, what) => { if (source.split(from).length !== 2) throw Error(what + ' fixture anchor changed'); return source.replace(from, to); };
registerHooks({load(url, context, next) {
  const file = url.startsWith('file:') ? url : '';
  if (file.endsWith('/memory/embeddings.ts')) {
    let s = fs.readFileSync(new URL(url), 'utf8');
    s = swap(s, '  async load() {', '  async load() { return;', 'model load');
    s = swap(s, '  async embed(texts: string[], aside?: () => Promise<void>): Promise<number[][]> {', '  async embed(texts: string[]): Promise<number[][]> { return globalThis.__memremoveEmbed(texts, this.manifest.dimensions);', 'embed');
    return {format: 'module-typescript', shortCircuit: true, source: s};
  }
  if (file.endsWith('/memory/eligibility.ts')) {
    const s = swap(fs.readFileSync(new URL(url), 'utf8'), 'export const eligibleLimits={chunk:12000};', 'export const eligibleLimits={get chunk(){return globalThis.__memremovePaged()?1:12000;},set chunk(_v){}};', 'eligible chunk');
    return {format: 'module-typescript', shortCircuit: true, source: s};
  }
  if (file.endsWith('/memory/worker-query.ts')) {
    const s = swap(fs.readFileSync(new URL(url), 'utf8'), 'export const scanLimits = { chunks: 8, budgetMs: 700 };', 'export const scanLimits = { get chunks(){return globalThis.__memremovePaged()?1:8;}, set chunks(_v){}, budgetMs: 700 };', 'scan limits');
    return {format: 'module-typescript', shortCircuit: true, source: s};
  }
  return next(url, context);
}});
`;

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // A turn whose text says "just answer" records the memory the turn was given; "run the search tool" runs the bot's memory_search.
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const out = savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(RESULTS)});
    const call = async (route, body) => { const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) }); return { status: response.status, result: await response.json().catch(() => null) }; };
    // the recall may be prefixed to the turn text, so the search line is tested first (its own words never ride a recall)
    const own = String(turn.text).trimEnd().split('\\n').pop() ?? '';
    if (own.includes('run the words tool')) {
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'search', ...(await call('/api/internal/memory/search', { query: 'ledgers', limit: 10 })) }) + '\\n');
    } else if (own.includes('run the search tool')) {
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'search', ...(await call('/api/internal/memory/search', { query: ${JSON.stringify(QUERY)}, limit: 10 })) }) + '\\n');
    } else if (own.includes('just answer')) {
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'answer', memory: String(turn.system ?? '') + '\\n' + JSON.stringify(turn.memoryContext ?? null) + '\\n' + String(turn.text ?? '') }) + '\\n');
    } else {
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'other' }) + '\\n');
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(RESULTS)}),JSON.stringify({kind:'error',result:{error:String(error)}}) + '\\n'); }); return;`;
  const fork = 'execArgv:["--experimental-strip-types"]';
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path'); const {pathToFileURL} = await import('node:url');
    const {registerHooks} = await import('node:module');
    const hook = path.join(process.env.MURAGE_DATA_DIR, 'memremove-b-helper-hook.mjs');
    fs.writeFileSync(hook, ${JSON.stringify(HELPER_HOOK)});
    registerHooks({load(url, context, next) {
      if (url.endsWith('/memory/worker-controller.ts')) { const source = fs.readFileSync(new URL(url),'utf8'); if (source.split(${JSON.stringify(fork)}).length !== 2) throw Error('helper fork fixture anchor changed'); return {format:'module-typescript',shortCircuit:true,source:source.replace(${JSON.stringify(fork)}, 'execArgv:["--experimental-strip-types","--import",' + JSON.stringify(pathToFileURL(hook).href) + ']')}; }
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const reader = await import(${JSON.stringify(new URL('./memory/index-reader.ts', import.meta.url).href)});
    let indexBlocked = false;
    setInterval(() => {
      const want = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-b-noindex'));
      if (want === indexBlocked) return;
      indexBlocked = want;
      if (want) reader.blockMemoryIndexReader(); else reader.unblockMemoryIndexReader();
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-b-noindex-state'), want ? 'blocked' : 'open');
    }, 50).unref();
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.memremove = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  const created = await api('POST', '/api/bots', { name: 'Memremove fixture', modelSelection: { instanceId: 'memremove', model: 'late-1' } });
  expect(created.status).toBe(201);
  bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  // The owner's own Remember (Memory page), so no conversation line holds these words: only a recall can bring them to a turn.
  for (const [n, line] of ['Fixture keeps green ledgers.', 'Fixture keeps blue journals.'].entries()) {
    const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: `memremove-b-meaning-${n}`, text: line });
    expect({ status: kept.status, state: kept.body.record?.state }, 'setup: the owner remembered the line').toEqual({ status: 200, state: 'active' });
  }
}, 180000);

afterAll(async () => { await fixture?.close(); });

/** Waits for a condition (setup runs outside a test, where expect.poll is not allowed). */
async function until(check: () => boolean | Promise<boolean>, timeoutMs: number, what: string) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) { if (Date.now() > end) throw Error(`setup: timed out waiting: ${what}`); await new Promise(resolve => setTimeout(resolve, 200)); }
}
async function say(text: string): Promise<Record<string, any> & { log: string[] }> {
  const before = results().length, logFrom = readFileSync(fixture.info.logPath, 'utf8').length;
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await until(() => results().length === before + 1, 60000, 'the turn recorded its result');
  await until(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy !== true, 30000, 'the turn ended');
  return { ...results()[before]!, log: readFileSync(fixture.info.logPath, 'utf8').slice(logFrom).split('\n') };
}
/** Setup control: the bot's memory_search answers the saved line with a score from the meaning search (no word of the query is in it),
 *  so the fake model, the helper's vectors and the index all work. A turn that merely carries the line does not show that: the owner's
 *  fresh saves ride every answer until the index has them (option Z). */
async function meaningIndexed() {
  await expect.poll(async () => {
    const searched = await say('Please run the search tool.');
    return (searched.result?.hits ?? []).some((hit: any) => String(hit.text).includes('green ledgers') && typeof hit.similarity === 'number');
  }, { timeout: 90000, interval: 1000 }).toBe(true);
}
/** The word index answers (false) or does not (true): the server blocks its own index reader while the flag file exists. */
async function wordIndexBlocked(on: boolean) {
  if (on) writeFileSync(flag('noindex'), ''); else rmSync(flag('noindex'), { force: true });
  await until(() => existsSync(flag('noindex-state')) && readFileSync(flag('noindex-state'), 'utf8') === (on ? 'blocked' : 'open'), 10000, 'the server switched its index reader');
}

it('R4 an owner turn whose helper answers in 600 ms carries a meaning-only match: the turn recall waits out the one deadline, not a 150 ms tier', async () => {
  await meaningIndexed();
  writeFileSync(flag('slow'), '');
  try {
    const slow = await say('Please just answer: what ' + SLOW_QUERY + '?');
    expect(slowEmbeds(), 'setup: the turn\'s recall asked the helper, which takes 600 ms').toBeGreaterThan(0);
    expect({ carried: slow.memory.includes('green ledgers'), skipped: slow.log.filter(line => line.includes('memory recall skipped')).length },
      'a meaning-only match the helper answered in 600 ms reaches the owner\'s turn').toEqual({ carried: true, skipped: 0 });
  } finally { rmSync(flag('slow'), { force: true }); }
}, 240000);

it('R5 a store larger than the helper\'s scan pages, the word index not answering: memory_search is partial with its note, the log says partial, the status cut is not null', async () => {
  await meaningIndexed();
  writeFileSync(flag('paged'), '');
  try {
    await wordIndexBlocked(true);
    const searched = await say('Please run the search tool.');
    expect({ kind: searched.kind, status: searched.status }, 'setup: the memory_search route answered').toEqual({ kind: 'search', status: 200 });
    const result = searched.result;
    expect({ partial: result.partial === true, missed: result.missed === true, reason: result.degradedReason, noted: typeof result.note === 'string' && result.note.startsWith('Partial results'), paged: typeof result.nextCursor === 'string' },
      'a paged memory_search is told it is partial').toEqual({ partial: true, missed: true, reason: 'MEMORY_RECALL_PARTIAL', noted: true, paged: true });
    expect(searched.log.some(line => line.includes('[memory] recall caller=tool cause=MEMORY_RECALL_SCAN_LIMIT outcome=partial')), 'the log names a paged tool search partial').toBe(true);
    await say('Please just answer once more: what ' + QUERY + '?');
    const status = await api('GET', '/api/memory/status');
    expect(status.status).toBe(200);
    expect(status.body.semantic?.lastRecall?.cut, 'the status reports the paged turn recall as cut').toBe('partial');
    // BM25 primary: the same paged helper, the word index answering: the word list is the answer and nothing marks it.
    await wordIndexBlocked(false);
    const answered = (await say('Please run the search tool.')).result;
    expect({ partial: answered.partial === true, missed: answered.missed === true, noted: typeof answered.note === 'string' && answered.note.startsWith('Partial results'), paged: typeof answered.nextCursor === 'string' },
      'with the word index answering a paged helper does not mark the answer').toEqual({ partial: false, missed: false, noted: false, paged: false });
  } finally { rmSync(flag('paged'), { force: true }); await wordIndexBlocked(false); }
}, 240000);

it('R5b a memory_search whose model answered after the 1 s cutoff, the word index not answering, but whose words match is partial and says so in its note (not a silent partial)', async () => {
  await meaningIndexed();
  writeFileSync(flag('stall'), '');
  try {
    await wordIndexBlocked(true);
    const searched = await say('Please run the words tool.');
    expect({ kind: searched.kind, status: searched.status }, 'setup: the memory_search route answered').toEqual({ kind: 'search', status: 200 });
    const result = searched.result;
    expect(JSON.stringify(result.results ?? result.hits ?? result).includes('green ledgers'), 'setup: the words matched a saved line').toBe(true);
    expect({ partial: result.partial === true, noted: typeof result.note === 'string' && result.note.startsWith('Partial results') },
      'a keyword-only answer found by words is told it is partial, with the note').toEqual({ partial: true, noted: true });
    // BM25 primary: the same late model, the word index answering: its list is the whole answer (memrecall-bm25-primary W3).
    await wordIndexBlocked(false);
    const answered = (await say('Please run the words tool.')).result;
    expect({ found: JSON.stringify(answered.hits ?? answered).includes('green ledgers'), partial: answered.partial === true, noted: typeof answered.note === 'string' && answered.note.startsWith('Partial results') },
      'with the word index answering a late model does not mark the answer').toEqual({ found: true, partial: false, noted: false });
  } finally { rmSync(flag('stall'), { force: true }); await wordIndexBlocked(false); }
}, 240000);
