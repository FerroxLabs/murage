// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-memsearch, MAIN-RULING memroot (3), the coverageComplete half through the real bot tool route on a started server with the REAL
// local model mounted (MURAGE_MEMORY_MODEL_DIR, the shipped app's bundled copy; the real helper embeds). The state: an owner action queues an
// already indexed and embedded record again (settings.ts reindex: approve, remember, correct; the receipt goes back to pending while its vector
// stays), and the word index has not taken it back yet. The recent window reads that record (recent.ts: not indexed) and reads to its end; the
// helper scored every readable record (no unvectored one). Before memroot (3) the window's readable match alone marked the answer
// recentFallback and coverageComplete=false, though nothing was left unread. Owners: this witness and server/memory/search.ts = q1024-memsearch.
// The model is read from <worktree>/.memsearch-model (untracked; the job copies the rig's verified copy there). No command text is executed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

// The shipped local model is not in the repo: a checkout without a copy skips this witness (extended tier, never the blocking gate); the lane's
// receipts and the gate rig run it with the copy in place.
const MODEL = process.env.MEMSEARCH_MODEL_DIR || fileURLToPath(new URL('../.memsearch-model', import.meta.url));
const HAS_MODEL = existsSync(join(MODEL, 'onnx', 'model_quantized.onnx'));
let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
const resultsPath = () => join(fixture.info.dataDir, 'memsearch-1024-results.jsonl');
const results = (): Array<Record<string, any>> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

beforeAll(async () => {
  if (!HAS_MODEL) return;
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // A turn whose own line says "find it" runs the bot's memory_search for "violet harbors"; any other turn saves the owner's own line once.
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const call = async (route, body) => {
      const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
      return { status: response.status, result: await response.json().catch(() => null) };
    };
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'memsearch-1024-results.jsonl');
    const said = String(turn.text), at = marker => said.lastIndexOf(marker);
    if (at('find it') > Math.max(at('violet harbors'), at('amber kettles'))) {
      const search = await call('/api/internal/memory/search', { query: 'violet harbors', limit: 10 });
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'find', search }) + '\\n');
    } else {
      const words = at('violet harbors') > at('amber kettles') ? 'The fixture keeps violet harbors.' : 'The fixture keeps amber kettles.';
      let saved, tries = 0;
      for (;;) {
        tries++;
        saved = await call('/api/internal/memory/save', {text:words, evidence:[{quote:words}], idempotencyKey:'memsearch-cov-' + turnId.replace(/[^A-Za-z0-9_-]/g,'')});
        if (saved.status !== 409 || tries >= 120) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'save', text: words, tries, ...saved }) + '\\n');
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memsearch-1024-results.jsonl'),JSON.stringify({kind:'error',status:-1,result:{error:String(error)}}) + '\\n'); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_MEMORY_MODEL_DIR: MODEL } as Record<string, string>, instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    const file = name => path.join(process.env.MURAGE_DATA_DIR, name);
    // once held, the word index takes every batch but the violet fact's (projection.ts): that one record stays queued, every other is indexed
    globalThis.__memsearchHeld = () => fs.existsSync(file('memsearch-held.json')) ? JSON.parse(fs.readFileSync(file('memsearch-held.json'), 'utf8')).id : null;
    // a timer in the server watches the receipts (no turns: every turn queues capture records of its own). It writes memsearch-obs.json (the
    // violet fact's receipt, and how many other receipts are owed). Once memsearch-repend exists it runs the owner action's queue step
    // (settings.ts reindex, the same two statements) for the violet fact and holds that one record back from the word index.
    const observe = (db) => {
      const fact = db.prepare("SELECT id, version FROM memory_records WHERE state='active' AND kind='fact' AND text LIKE '%violet harbors%' ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
      if (!fact) return null;
      if (fs.existsSync(file('memsearch-repend'))) {
        fs.rmSync(file('memsearch-repend'));
        db.prepare("INSERT INTO memory_projection_receipts VALUES(?,?,0,'pending','pending',NULL) ON CONFLICT(record_id,record_version,index_generation) DO UPDATE SET lexical_status='pending',embedding_status='pending',error=NULL").run(fact.id, fact.version);
        db.exec("UPDATE memory_meta SET data_revision=data_revision+1");
        fs.writeFileSync(file('memsearch-held.json'), JSON.stringify({ id: fact.id }));
        fs.writeFileSync(file('memsearch-repended.json'), JSON.stringify({ id: fact.id, version: fact.version }));
      }
      const receipt = db.prepare("SELECT lexical_status AS lexical, embedding_status AS embedding FROM memory_projection_receipts WHERE record_id=? AND record_version=?").get(fact.id, fact.version);
      const othersOwed = Number(db.prepare("SELECT count(*) AS n FROM memory_projection_receipts WHERE (lexical_status='pending' OR embedding_status='pending') AND NOT (record_id=? AND record_version=?)").get(fact.id, fact.version).n);
      const owedDetail = othersOwed ? db.prepare("SELECT r.kind AS kind, r.state AS state, p.lexical_status AS lexical, p.embedding_status AS embedding, p.error AS error FROM memory_projection_receipts p LEFT JOIN memory_records r ON r.id=p.record_id AND r.version=p.record_version WHERE (p.lexical_status='pending' OR p.embedding_status='pending') AND NOT (p.record_id=? AND p.record_version=?) LIMIT 6").all(fact.id, fact.version) : [];
      return { id: fact.id, version: fact.version, ...receipt, othersOwed, owedDetail };
    };
    globalThis.__memsearchDb = null;
    // the indexer is woken by writes and sleeps between them (no timer of its own while it found nothing, worker-controller.ts tick): a receipt
    // still owed after a quiet spell gets the same projection wake a write would raise, every few seconds, until the backlog is gone
    const wake = await import(${JSON.stringify(new URL('./memory/wake.ts', import.meta.url).href)});
    let lastWake = 0;
    setInterval(() => { try { const db = globalThis.__memsearchDb; const seen = db && observe(db); if (seen && seen.othersOwed > 0 && Date.now() - lastWake > 4000) { lastWake = Date.now(); wake.raise('projection'); } if (seen) { const key = [seen.lexical, seen.embedding, seen.othersOwed].join('/'); if (key !== globalThis.__memsearchKey) { globalThis.__memsearchKey = key; fs.appendFileSync(file('memsearch-timeline.txt'), Math.round(process.uptime()) + 's ' + key + '\\n'); } fs.writeFileSync(file('memsearch-obs.tmp'), JSON.stringify(seen)); fs.renameSync(file('memsearch-obs.tmp'), file('memsearch-obs.json')); } } catch (error) { fs.writeFileSync(file('memsearch-obs-error.txt'), String(error)); } }, 500).unref();
    // at each search: the receipts exactly as the search sees them (written before it reads)
    globalThis.__memsearchBefore = (db) => { globalThis.__memsearchDb = db; const seen = observe(db); if (seen) fs.writeFileSync(file('memsearch-state.json'), JSON.stringify(seen)); };
    globalThis.__memsearchDiag = (o) => fs.writeFileSync(file('memsearch-diag.json'), JSON.stringify(o));
    registerHooks({load(url, context, next) {
      if (url.endsWith('/memory/search.ts')) { const source = fs.readFileSync(new URL(url),'utf8'); const start = '  const options=withReaderRule(access,given);';
        if (source.split(start).length !== 2) throw Error('state fixture anchor changed');
        return {format:'module-typescript',shortCircuit:true,source:source.replace(start,start+' globalThis.__memsearchBefore?.(database());').replace('  if(cut||boundedScan||fallback)coverage=false;', '  globalThis.__memsearchDiag?.({coverage,cut,boundedScan,fallback,scanCut,partial,helperAnswered,cached:Boolean(cached),reader:memoryIndexReaderState(),helperCoverage:result.coverageComplete,unvectored:result.unvectored?.slice(0,5),unvectoredN:result.unvectored?.length,unvectoredMore:result.unvectoredMore,vectorModel:result.vectorModel,vectorRows:result.vectorRows,unscored:lists.unscored,incomplete:lists.incomplete,paged:lists.paged,pendingScan,pendingReadable:lists.pendingReadable,windowComplete:windowScan.complete,degraded:result.degradedReason}); if(cut||boundedScan||fallback)coverage=false;')}; }
      if (url.endsWith('/memory/projection.ts')) { let source = fs.readFileSync(new URL(url),'utf8');
        const many = 'export function pendingProjectionRecords(db:DatabaseSync,limit=16,deletionsOnly:boolean|"removals"=false) {', one = 'export function pendingProjectionRecord(db:DatabaseSync,id:string,version:number) {';
        if (source.split(many).length !== 2 || source.split(one).length !== 2) throw Error('hold fixture anchor changed');
        source = source.replace(many, many + ' globalThis.__memsearchDb=db; const held=globalThis.__memsearchHeld?.(); return heldOut(db,limit+1,deletionsOnly).filter(row=>row.id!==held).slice(0,limit); } function heldOut(db:DatabaseSync,limit=16,deletionsOnly:boolean|"removals"=false) {')
          .replace(one, one + ' if(globalThis.__memsearchHeld?.()===id)return [];');
        return {format:'module-typescript',shortCircuit:true,source}; }
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const cfgFile = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile,'utf8'));
    cfg.instances.memsearch = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(cfgFile,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 180000);

afterAll(async () => { await fixture?.close(); });

it.skipIf(!HAS_MODEL)('W-COVERED-BOOTED a re-queued, already embedded record read to the end by the recent window is coverage, not a fallback, with the real model (MAIN-RULING memroot (3))', async () => {
  const created = await api('POST', '/api/bots', { name: 'Memsearch coverage fixture', modelSelection: { instanceId: 'memsearch', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  const say = async (text: string) => {
    const before = results().length;
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true, { timeout: 30000 }).toBe(false);
    return results()[before]!;
  };
  expect(await say('The fixture keeps amber kettles.'), 'setup: the first save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  const fresh = await say('The fixture keeps violet harbors.');
  expect(fresh, 'setup: the violet save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  const statePath = join(fixture.info.dataDir, 'memsearch-state.json');
  const state = () => existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, any> : {};
  const obsPath = join(fixture.info.dataDir, 'memsearch-obs.json');
  const obs = (): Record<string, any> => { try { return JSON.parse(readFileSync(obsPath, 'utf8')); } catch { return {}; } };
  const settle = async (done: () => boolean, ms: number) => { for (const started = Date.now(); Date.now() - started < ms && !done();) await new Promise(resolve => setTimeout(resolve, 1000)); };
  // the real helper indexes and EMBEDS the violet fact (embedding_status 'indexed' needs the model; without one it is 'unavailable'); no turns while waiting
  // no turns while waiting: every turn queues capture records of its own, and a claimable capture job is taken before the index batch
  const embeddedNow = () => obs().lexical === 'indexed' && obs().embedding === 'indexed';
  // the helper starts on the first memory search (a turn that asks), loads the model, and then indexes the backlog: one asking turn, another only after a long quiet spell
  for (const started = Date.now(); Date.now() - started < 420000 && !(embeddedNow() && obs().othersOwed === 0);) { await say('Please find it: what does the fixture keep?'); await settle(() => embeddedNow() && obs().othersOwed === 0, 120000); }
  const embedded = { lexical: obs().lexical, embedding: obs().embedding, othersOwed: obs().othersOwed };
  expect(embedded, `setup: the real model embedded the violet fact and the index drained (owed ${JSON.stringify(obs().owedDetail)}; timeline ${existsSync(join(fixture.info.dataDir, 'memsearch-timeline.txt')) ? readFileSync(join(fixture.info.dataDir, 'memsearch-timeline.txt'), 'utf8').split('\n').slice(-30).join(' ') : 'none'}; server: ${readFileSync(fixture.info.logPath, 'utf8').split('\n').filter(line => /memory|index|model|helper|embed|walok/i.test(line)).slice(-25).join(' || ').slice(0, 6000)})`).toEqual({ lexical: 'indexed', embedding: 'indexed', othersOwed: 0 });
  // the owner action queues it again and the word index does not take it back: its receipt is owed, its vector is still there
  writeFileSync(join(fixture.info.dataDir, 'memsearch-repend'), '1');
  await settle(() => existsSync(join(fixture.info.dataDir, 'memsearch-repended.json')) && obs().lexical === 'pending' && obs().othersOwed === 0, 120000);
  const recallLines = () => readFileSync(fixture.info.logPath, 'utf8').split('\n').filter(line => /recall caller=tool /.test(line));
  const before = recallLines().length;
  const found = await say('Please find it: what does the fixture keep?');
  const line = recallLines().slice(before).at(-1);
  const cause = line ? /cause=(\S+)/.exec(line)?.[1] ?? null : null;
  expect(existsSync(join(fixture.info.dataDir, 'memsearch-repended.json')), 'setup: the owner queue step ran').toBe(true);
  expect({ lexical: state().lexical, embedding: state().embedding, id: state().id }, `setup: at the search the violet fact is owed to the word index (others owed then ${state().othersOwed}, from this turn's own capture)`).toEqual({ lexical: 'pending', embedding: 'pending', id: fresh.result.candidateId });
  const result = found.search?.result ?? {};
  expect({ status: found.search?.status, fresh: (result.hits ?? []).some((hit: any) => hit.id === fresh.result.candidateId) }, 'setup: the answer holds the violet fact').toEqual({ status: 200, fresh: true });
  expect({ partial: result.partial ?? false, recallMode: result.recallMode ?? null, missed: result.missed ?? false, cause }, 'setup: the helper answered in full (meaning search ran)').toEqual({ partial: false, recallMode: null, missed: false, cause: null });
  // MAIN-RULING memroot (3): the window read to its end with the word index answering, and the helper scored every readable record (the owed
  // one keeps its vector): the answer is complete and is not a recent fallback.
  expect({ coverageComplete: result.coverageComplete, fallback: result.recentFallback ?? false }, `a finished walk over an owed, embedded record is coverage (search inputs ${existsSync(join(fixture.info.dataDir, 'memsearch-diag.json')) ? readFileSync(join(fixture.info.dataDir, 'memsearch-diag.json'), 'utf8') : 'none'})`).toEqual({ coverageComplete: true, fallback: false });
}, 900000);
