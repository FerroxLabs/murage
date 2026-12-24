// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// c13 (SIMPLIFY-AUDIT-1024 row 9, fd-deleteaudit-1025 section 7): the owner's save from a source whose capture job FAILED, through
// the shipped HTTP door on a started server. The field state is reproduced, not mocked: the worker is starved (as in MEMSAVE-1024),
// then the owner line's capture is deferred as a stale publication three times by the real jobs.ts path (deferStaleMemoryWork, the
// attempt cap at jobs.ts:435), so it is `failed` MEMORY_STALE_REQUEUE_LIMIT when the fake engine calls POST /api/internal/memory/save
// ONCE with the turn's own memory credential. v6b answered 400 "its capture did not complete"; the owner's save is kept now.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const staleJobs = await import('../memory/jobs.ts'), staleDb = (await import('../database.ts')).database();
    for (const row of staleDb.prepare("SELECT id FROM memory_jobs WHERE stage='capture' AND status IN ('pending','deferred','partial')").all()) {
      for (let attempt = 1; attempt <= 3; attempt++) {
        const at = Date.now() + 60000 * attempt, work = staleJobs.claimMemoryJob('stale-fixture', at, undefined, { jobId: String(row.id) });
        if (!work || !staleJobs.deferStaleMemoryWork(work, 'stale-fixture', 'MEMORY_STALE_REQUEUE_LIMIT', at)) throw Error('stale fixture could not defer ' + row.id);
      }
    }
    const before = staleDb.prepare("SELECT j.status,j.error FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision WHERE j.stage='capture' AND s.speaker='owner'").all().map(r => ({...r}));
    const response = await fetch(new URL('/api/internal/memory/save', env.MURAGE_HARNESS_URL), {
      method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)},
      body: JSON.stringify({text:'The fixture uses blue folders.', evidence:[{quote:'The fixture uses blue folders.'}], idempotencyKey:'c13-failed'})
    });
    const result = await response.json();
    saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'c13-failed-result.json'), JSON.stringify({before, status:response.status, result}));
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'save HTTP ' + response.status,threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'c13-failed-result.json'),JSON.stringify({error:String(error)})); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (url.endsWith('/memory/worker-controller.ts')) {
        // the starved worker: its every claim of queued work finds no room, as the field log shows for capture (BG_DEFERRED)
        const source = fs.readFileSync(new URL(url),'utf8'), claim = 'claimMemoryJob(this.owner';
        if (source.split(claim).length - 1 < 5) throw Error('worker claim fixture anchor changed');
        return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(claim,'((..._starved:unknown[])=>null)(this.owner')};
      }
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.c13save = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

it('W-C13-HTTP the owner saves from a line whose capture failed at the attempt cap: the save is kept and the capture redriven, not 400', async () => {
  const created = await api('POST', '/api/bots', { name: 'C13 fixture', modelSelection: { instanceId: 'c13save', model: 'late-1' } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'The fixture uses blue folders.' })).status).toBe(202);
  const resultPath = join(fixture.info.dataDir, 'c13-failed-result.json');
  await expect.poll(() => existsSync(resultPath), { timeout: 30000 }).toBe(true);
  const result = JSON.parse(readFileSync(resultPath, 'utf8'));
  // setup: the field state was reached before the save (else this is not the case the cut is about)
  expect(result.before).toEqual([{ status: 'failed', error: 'MEMORY_STALE_REQUEUE_LIMIT' }]);
  expect(result).toMatchObject({ status: 200, result: { state: 'active', pendingReview: false } });
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try {
    const cited = db.prepare("SELECT j.status FROM memory_evidence e JOIN memory_records r ON r.id=e.record_id AND r.kind='fact' JOIN memory_jobs j ON j.source_id=e.source_id AND j.source_revision=e.source_revision AND j.stage='capture'").all();
    expect(cited).toEqual([{ status: 'complete' }]);
  } finally { db.close(); }
}, 60000);
