// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { launchVerificationServer } from '../../scripts/control-murage.ts';

it.each(['peer', 'bot-access', 'room-share', 'phone', 'routine', 'email', 'browser', 'unreadable', 'recover'])(
  'listens and reports a recovery failure without changing the damaged %s queue', async kind => {
    const file = kind === 'unreadable' || kind === 'recover' ? 'peer' : kind;
    const original = kind === 'recover' ? '{"version":1,"entries":[]}' : '{private-fixture';
    const fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
      const { mkdirSync, writeFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      const folder = join(process.env.MURAGE_DATA_DIR, 'decision-queues');
      mkdirSync(folder, {recursive:true});
      const file = join(folder, ${JSON.stringify(file + '.json')});
      ${kind === 'unreadable' ? 'mkdirSync(file); writeFileSync(join(file, "kept"), "private-fixture");' : `writeFileSync(file, ${JSON.stringify(original)});`}
      ${kind === 'recover' ? `
        const {registerHooks} = await import('node:module');
        registerHooks({load(url, context, next) {
          const loaded = next(url, context);
          if (!url.endsWith('/server/decision/implementation.ts')) return loaded;
          const anchor = 'export async function recover():Promise<void>{';
          const source = String(loaded.source);
          if (!source.includes(anchor)) throw Error('recovery fault anchor missing');
          return {...loaded, source:source.replace(anchor, anchor+"throw new Error('queue-recovery-source-missing');")};
        }});
      ` : ''}
    ` }).catch(error => {
      const path = String(error.message).split('see ')[1];
      if (path) throw new Error(readFileSync(path.trim(), 'utf8').slice(-6000), {cause:error});
      throw error;
    });
    try {
      const response = await fetch(fixture.info.url + '/api/health');
      expect(response.status).toBe(200);
      const health = await response.json() as { decisionRecoveryFailed: unknown };
      expect(health.decisionRecoveryFailed).toMatchObject({ code: kind === 'recover' ? 'queue-recovery-source-missing' : 'decision-recovery-failed', at: expect.any(Number) });
      const path = join(fixture.info.dataDir, 'decision-queues', file + '.json');
      expect(readFileSync(kind === 'unreadable' ? join(path, 'kept') : path, 'utf8')).toBe(kind === 'unreadable' ? 'private-fixture' : original);
      expect(readFileSync(fixture.info.logPath, 'utf8')).not.toContain('private-fixture');
    } finally { await fixture.close(); }
  });

// The start's `finally` clears the recovery-only generation map. Real start, real index.ts: a seed is put in the map just before the recovery
// step, and a probe line (written after the `finally`, before the sweep high-water mark) reports what is left in it and in the context map.
it('the real start leaves no recovery-time generation context behind once recovery has finished', async () => {
  const fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
    const { registerHooks } = await import('node:module');
    registerHooks({load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/server/index.ts')) return loaded;
      const source = String(loaded.source);
      const before = '  if (isReadOnly()) await recover();';
      const after = 'const cardSweepHigh = messagesHighWater();';
      if (source.split(before).length !== 2 || source.split(after).length !== 2) throw Error('boot probe anchor missing');
      return {...loaded, source: source
        .replace(before, "decisionRecoveryByGeneration.set('probe-generation', {generation:'probe-generation'}); decisionRecoveryContexts.set('probe-thread', {generation:'probe-generation', threadId:'probe-thread'}); globalThis.__decisionRecoverySeeded = decisionRecoveryOpen && decisionRecoveryByGeneration.has('probe-generation') && decisionRecoveryContexts.has('probe-thread'); " + before)
        .replace(after, "appendFileSync(join(DATA_DIR, 'recovery-probe.json'), JSON.stringify({seeded: globalThis.__decisionRecoverySeeded === true, byGeneration: decisionRecoveryByGeneration.size, contexts: decisionRecoveryContexts.size, open: decisionRecoveryOpen})); " + after)};
    }});
  ` }).catch(error => {
    const path = String(error.message).split('see ')[1];
    if (path) throw new Error(readFileSync(path.trim(), 'utf8').slice(-6000), {cause:error});
    throw error;
  });
  try {
    expect((await fetch(fixture.info.url + '/api/health')).status).toBe(200);
    expect(JSON.parse(readFileSync(join(fixture.info.dataDir, 'recovery-probe.json'), 'utf8'))).toEqual({ seeded: true, byGeneration: 0, contexts: 0, open: false });
  } finally { await fixture.close(); }
});

it('prunes stale delivery receipts behind a full page of live approvals and wraps', async () => {
  const bridge = `
    if (path === '/api/queue-receipt-fixture' && method === 'POST') {
      const body = await readBody(req);
      const db = database();
      const { writeQueueDelivery } = await import('./decision/records.ts');
      const queue = producerQueue('peer');
      const seed = (id, kind) => writeQueueDelivery(db, id, {kind, inputHash:'fixture', answerId:id, delivery:'failed'});
      if (body.op === 'seed') {
        const bot = store.bot(body.botId);
        await withOwnerDecisionAuthority(req, url, bot.id, bot.threadId, async authority => {
          for (let i = 0; i < 24; i++) {
            const ref = 'receipt-fixture-' + i;
            const opened = queue.open({authority, ref, tool:'ask_user', input:{text:ref},
              action:{requestId:ref, tool:'ask_user', options:['Allow','Deny']},
              view:{title:'Fixture', subtitle:ref}, base:{approve:null, source:'no-grant'}});
            if (opened.outcome.kind !== 'card') throw Error('fixture approval did not open');
            queue.presentNow(opened, opened.outcome.ref, () => {});
            seed(opened.outcome.ref.approvalId, 'peer');
          }
        });
        for (let i = 0; i < 15; i++) seed('stale-' + String(i).padStart(2, '0'), 'skill');
        const { memoryApprovalQueue } = await import('./memory/authority.ts');
        memoryApprovalQueue();
        seed('unverified-memory', 'memory');
      }
      if (body.op === 'insert-early') seed('000-early', 'skill');
      if (body.op === 'tick') globalThis.queueReceiptTick();
      const live = queue.pendingApprovals().map(item => item.approvalId).sort();
      const receipts = db.prepare("SELECT key,value FROM decision_continuations WHERE key GLOB 'queue-answer:*' ORDER BY key").all()
        .map(row => [String(row.key).slice('queue-answer:'.length), JSON.parse(String(row.value)).answerId]);
      const kinds = db.prepare("SELECT key FROM decision_continuations WHERE key GLOB 'queue-required:*' ORDER BY key").all()
        .map(row => String(row.key).slice('queue-required:'.length));
      return json(res, 200, {live, receipts, kinds});
    }
  `;
  const fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
    const { registerHooks } = await import('node:module');
    registerHooks({load(url, context, next) {
      const loaded = next(url, context);
      if (url.endsWith('/server/decision/implementation.ts')) {
        return {...loaded, source: \`
          const setInterval = (callback, delay) => {
            if (delay === 3600000) globalThis.queueReceiptTick = callback;
            return globalThis.setInterval(callback, delay);
          };
        \` + String(loaded.source)};
      }
      if (!url.endsWith('/server/index.ts')) return loaded;
      const source = String(loaded.source);
      const boot = '  if (isReadOnly()) await recover();';
      const route = '    // GET/PUT /api/bots/:id/access lives in server/settings/access-routes.ts';
      if (source.split(boot).length !== 2 || source.split(route).length !== 2) throw Error('receipt fixture anchors changed');
      return {...loaded, source:source.replace(route, ${JSON.stringify(bridge)} + route).replace(boot, \`
        (await import('./decision/records.ts')).writeQueueDelivery(database(), 'boot-stale',
          {kind:'skill', inputHash:'fixture', answerId:'boot-stale', delivery:'failed'});
      \` + boot)};
    }});
  `});
  try {
    const {secret} = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as {secret: string};
    const headers = {'content-type':'application/json', 'x-murage-surface':'desktop', 'x-murage-surface-secret':secret};
    async function post<Result>(path: string, body: unknown, status = 200) {
      const response = await fetch(fixture.info.url + path, { method:'POST', headers, body:JSON.stringify(body) });
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(status);
      return result as Result;
    }
    const made = await post<{bot: {id: string}}>('/api/bots', {name:'Receipt fixture', modelSelection:{instanceId:'fixture', model:'fake-model'}}, 201);
    const probe = (op: string) => post<{live: string[]; receipts: [string, string][]; kinds: string[]}>('/api/queue-receipt-fixture', {op, botId:made.bot.id});
    const boot = await probe('read');
    const seeded = await probe('seed');
    expect(seeded.live).toHaveLength(24);
    const first = await probe('tick');
    await probe('insert-early');
    const second = await probe('tick');
    const third = await probe('tick');
    const wrapped = await probe('tick');

    const stale = Array.from({length:15}, (_, i) => 'stale-' + String(i).padStart(2, '0'));
    const snapshot = (ids: string[], kinds: string[]) => ({
      live: seeded.live, receipts: ids.map(id => [id, id]), kinds,
    });
    const tail = ['unverified-memory'];
    const allKinds = ['memory', 'peer', 'skill'];
    expect({boot, seeded, first, second, third, wrapped}).toEqual({
      boot: {live:[], receipts:[], kinds:[]},
      seeded: snapshot([...seeded.live, ...stale, ...tail], allKinds),
      first: snapshot([...seeded.live, ...stale, ...tail], allKinds),
      second: snapshot(['000-early', ...seeded.live, ...stale.slice(8), ...tail], allKinds),
      third: snapshot(['000-early', ...seeded.live, ...tail], allKinds),
      wrapped: snapshot([...seeded.live, ...tail], ['memory', 'peer']),
    });
  } finally { await fixture.close(); }
}, 60_000);
