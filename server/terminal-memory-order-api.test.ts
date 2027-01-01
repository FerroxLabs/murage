// SPDX-License-Identifier: AGPL-3.0-or-later
// Producer owner: recall-fix-e. Consumer owner: MAIN (R7 terminal ordering).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { launchMemoryVerificationServer, waitForMemoryFixtureWindow } from './testing/memory-verification-fixture.ts';
import { POWER_BLOCK_UNWRAP_SOURCE } from './testing/power-block-test.ts';

for (const scenario of ['claude', 'acp', 'synchronous', 'duplicate', 'throwing', 'refused', 'slow-claim', 'pending', 'leased'] as const) for (const room of [false, true]) {
  const engine = scenario === 'pending' || scenario === 'leased' ? 'slow-claim' : scenario;
  it(`${scenario} ${room ? 'room' : 'direct'}: terminal source commits under its live matched generation before revoke and idle`, async () => {
    const url = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
    const fixture = await launchMemoryVerificationServer(process.env, undefined, { instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      await import(${url('server/testing/fake-engine-env-preload.mjs')});
      await import(${url('server/testing/idle-load-preload.mjs')});
      const {registerHooks}=await import('node:module');
      registerHooks({load(url,context,next){
        const result=next(url,context);
        if(!url.endsWith('/server/memory/bundle.ts'))return result;
        const source=String(result.source),anchor='options = withReaderRule(access, options);';
        if(source.split(anchor).length!==2)throw Error('terminal reader fixture entry moved');
        return {...result,source:source.replace(anchor,'globalThis.__terminalFixtureRead(query, access.threadId); '+anchor)};
      }});
      if (${JSON.stringify(engine)}==='synchronous'||${JSON.stringify(engine)}==='refused') {
        registerHooks({load(url,context,next){
          const result=next(url,context);
          if (${JSON.stringify(engine)}==='refused'&&url.endsWith('/server/memory/terminal.ts')) {
            const source=String(result.source);
            const grant='beginBgGrant({ bytes: Number.MAX_SAFE_INTEGER, expiresAt: deadline });';
            if(source.split(grant).length!==2)throw Error('terminal native grant fixture entry moved');
            return {...result,source:source.replace(grant,'beginBgGrant({ bytes: 1, expiresAt: deadline });')};
          }
          if(${JSON.stringify(engine)}!=='synchronous'||!url.endsWith('/server/testing/fake-late-terminal-driver.ts'))return result;
          const source=String(result.source),start='            setTimeout(() => {',end='            }, Number(input.environment.FAKE_LATE_REPLY_DELAY_MS ?? 25));';
          if(!source.includes(start)||!source.includes(end))throw Error('synchronous fixture entry moved');
          return {...result,source:source.replace(start,'            (() => {').replace(end,'            })();')};
        }});
        if (${JSON.stringify(engine)}==='synchronous') {
          const {BUILT_IN_DRIVERS}=await import(${url('server/drivers/builtIn.ts')});
          const {makeLateTerminalDriver}=await import(${url('server/testing/fake-late-terminal-driver.ts')});
          BUILT_IN_DRIVERS.push(makeLateTerminalDriver({fencedDefaults:true}));
        }
      }
      const fs=await import('node:fs'),path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json'),config=JSON.parse(fs.readFileSync(file,'utf8'));
      if (${JSON.stringify(engine)}==='acp') config.instances.verification={driver:'grokAgent',config:{cli:${JSON.stringify(join(process.cwd(), 'server/testing/fake-acp-cli.ts'))}},environment:{
        FAKE_ACP_UNIQUE_SESSIONS:'1',FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized'}};
      if (${JSON.stringify(engine)}==='synchronous') config.instances.verification={driver:'fakeLateTerminal',config:{}};
      fs.writeFileSync(file,JSON.stringify(config));
      const {InternalCapabilities}=await import(${url('server/internal-capabilities.ts')});
      const {Store}=await import(${url('server/store.ts')});
      const {database}=await import(${url('server/database.ts')});
      const {ioGrantSnapshot}=await import(${url('server/io-meter.ts')});
      let refusedBefore=0, cacheSize, slowClaim;
      const {ioBudget}=await import(${url('server/io-budget.ts')});
      const {MEMORY_CLAIM_SQL}=await import(${url('server/memory/jobs.ts')});
      if (${JSON.stringify(engine)}==='duplicate') {
        const {EventBus}=await import(${url('server/harness/bus.ts')});
        const subscribe=EventBus.prototype.subscribeExecution;
        EventBus.prototype.subscribeExecution=function(listener,...args){
          if(String(listener).includes('observeOwnerLimitProvider(event)'))return subscribe.call(this,event=>{listener(event);if(event.type==='turn.completed')listener(event);},...args);
          return subscribe.call(this,listener,...args);
        };
      }
      const owners=new Map(),trace=row=>fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR,'terminal-order.jsonl'),JSON.stringify(row)+'\\n');
      const terminalTurns=new Map();
      let heldJob, releaseResult;
      if (${JSON.stringify(scenario)}==='pending' || ${JSON.stringify(scenario)}==='leased') {
        const {MemoryWorkerController}=await import(${url('server/memory/worker-controller.ts')});
        const worker=MemoryWorkerController.prototype, tick=worker.tick, receive=worker.receiveWorkerMessage;
        // Hold the real worker before its claim or after its helper has answered, across the next send.
        worker.tick=function(...args){
          if (heldJob && ${JSON.stringify(scenario)}==='pending') return;
          return tick.apply(this,args);
        };
        worker.receiveWorkerMessage=function(child,message){
          if (heldJob && message?.type==='result' && message.result?.id===heldJob) {
            const settle=this.settleStale;
            this.settleStale=function(error,...args){
              const result=settle.call(this,error,...args);
              if(this.work?.id===message.result.id) trace({step:'late',thread:terminalTurns.keys().next().value,error:error.message});
              return result;
            };
            releaseResult=()=>receive.call(this,child,message);
            fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'result-held'),'');
            return;
          }
          return receive.call(this,child,message);
        };
      }
      const capture=(thread,turn)=>database().prepare("SELECT j.status,j.coverage,p.record_id AS checkpoint FROM memory_sources s LEFT JOIN memory_jobs j ON j.source_id=s.id AND j.source_revision=s.revision AND j.stage='capture' AND j.stage_version='1' LEFT JOIN memory_checkpoint_publications p ON p.job_id=j.id WHERE s.thread_id=? AND s.turn_id=? AND s.kind='text' AND s.message_id IS NOT NULL AND s.speaker!='owner'").all(thread,turn);
      globalThis.__terminalFixtureRead=(query,thread)=>{
        if(query!=='Read the terminal fixture.'||!terminalTurns.has(thread))return;
        const turn=terminalTurns.get(thread);
        trace({step:'read',thread,turn,rows:capture(thread,turn).map(row=>({...row,checkpoint:Boolean(row.checkpoint)}))});
        heldJob=undefined;
        releaseResult?.();
        releaseResult=undefined;
      };
      const begin=InternalCapabilities.prototype.begin;
      InternalCapabilities.prototype.begin=function(bot,thread,...rest){const result=begin.call(this,bot,thread,...rest);owners.set(thread,this);return result;};
      const mark=Store.prototype.markTerminalAssistantMessage;
      const thrown=new Set();
      Store.prototype.markTerminalAssistantMessage=function(thread,turn,outcome,...rest){
        const registry=owners.get(thread),generation=registry?.activeGeneration(thread);
        const live=Boolean(generation&&registry.dispatchingGeneration(thread,turn)===generation);
        if (${JSON.stringify(engine)}==='throwing'&&!thrown.has(thread)) {
          thrown.add(thread);trace({step:'marker',thread,turn,outcome,live,source:false});throw Error('fixture terminal persistence failed');
        }
        const result=mark.call(this,thread,turn,outcome,...rest);
        if (${JSON.stringify(engine)}==='refused') {
          // Force a WAL spill while the one-byte grant is live. Finished work commits outside the grant.
          cacheSize=database().prepare('PRAGMA cache_size').get().cache_size;
          database().exec('PRAGMA cache_size=1');
          refusedBefore=ioGrantSnapshot().refusedWrites;
        }
        const source=result?database().prepare('SELECT id,revision FROM memory_sources WHERE id=?').get('message:'+thread+':'+result.id):undefined;
        if (source && ${JSON.stringify(engine)}==='slow-claim') {
          const db=database(), prepare=db.prepare;
          db.prepare=function(sql,...args) {
            const statement=prepare.call(this,sql,...args);
            if (sql===MEMORY_CLAIM_SQL.payload && ioBudget.currentSource()==='memory-terminal') {
              db.prepare=prepare;
              const get=statement.get;
              statement.get=function(...values) {
                statement.get=get;
                try {
                  prepare.call(db,'WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000) SELECT sum(x) FROM n').get();
                  slowClaim='finished';
                } catch (error) {
                  slowClaim=error.errcode===9?'interrupted':'failed';
                  throw error;
                }
                return get.apply(this,values);
              };
            }
            return statement;
          };
        }
        if(source&&!terminalTurns.has(thread))terminalTurns.set(thread,turn);
        trace({step:'marker',thread,turn,outcome,live,source:Boolean(source)});return result;
      };
      const complete=InternalCapabilities.prototype.completeProviderTurn;
      InternalCapabilities.prototype.completeProviderTurn=function(thread,turn){
        const db=database(),job=db.prepare("SELECT j.id,j.status,j.cursor,j.coverage FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id AND j.source_revision=s.revision AND j.stage='capture' AND j.stage_version='1' WHERE s.thread_id=? AND s.turn_id=? AND s.kind='text' AND s.message_id IS NOT NULL AND s.speaker!='owner'").get(thread,turn);
        if(terminalTurns.get(thread)===turn) heldJob=job?.id;
        const publication=job&&db.prepare('SELECT record_id FROM memory_checkpoint_publications WHERE job_id=?').get(job.id);
        const refusals=${JSON.stringify(engine)}==='refused'?ioGrantSnapshot().refusedWrites-refusedBefore:0;
        if (cacheSize!==undefined) db.exec('PRAGMA cache_size='+cacheSize);
        complete.call(this,thread,turn);trace({step:'revoke',thread,turn,live:Boolean(this.activeGeneration(thread)),capture:job?.status,coverage:job?.coverage,checkpoint:Boolean(publication),refusals,slowClaim});
      };
    ` });
    try {
      const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
      const api = async (method: string, path: string, body?: unknown) => {
        const response = await fetch(fixture.info.url + path, { method, headers: { 'content-type': 'application/json', 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret }, body: body === undefined ? undefined : JSON.stringify(body) });
        expect(response.ok).toBe(true); return await response.json() as any;
      };
      const { bot } = await api('POST', '/api/bots', { name: 'Terminal fixture' });
      await api('PATCH', `/api/bots/${bot.id}`, { computer: 'off', browser: false, composio: false });
      const target = room ? (await api('POST', '/api/groups', { name: 'Terminal room', memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } })).group : bot;
      await waitForMemoryFixtureWindow();
      const route = room ? `/api/groups/${target.id}/messages` : `/api/bots/${bot.id}/messages`;
      await api('POST', route, { threadId: target.threadId, text: 'The fixture garden gate is green.' });
      const trace = () => {
        const file = join(fixture.info.dataDir, 'terminal-order.jsonl');
        return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.thread === target.threadId) : [];
      };
      await expect.poll(() => trace().some(row => row.step === 'marker'), { timeout: 45_000 }).toBe(true);
      await expect.poll(async () => {
        const state = await api('GET', '/api/bots?messages=0');
        return room ? Boolean(state.groups.find((g: any) => g.id === target.id)?.busyBotId) : Boolean(state.bots.find((b: any) => b.id === bot.id)?.busy);
      }, { timeout: 15_000 }).toBe(false);
      const rows = trace();
      expect(rows.map(row => row.step)).toEqual(engine === 'duplicate' ? ['marker', 'revoke', 'revoke'] : ['marker', 'revoke']);
      expect(rows[0]).toMatchObject({ outcome: 'completed', live: true, source: engine !== 'throwing' });
      expect(rows[1]).toMatchObject({ turn: rows[0].turn, live: false });
      if (engine !== 'throwing' && engine !== 'refused' && engine !== 'slow-claim') {
        expect(rows[1].capture).toMatch(/^(complete|pending)$/);
        expect(rows[1].checkpoint).toBe(rows[1].capture === 'complete');
      }
      if (engine === 'refused') expect(rows[1]).toMatchObject({ capture: 'pending', checkpoint: false, refusals: 1 });
      if (engine === 'slow-claim') {
        expect(rows[1].slowClaim).toBe('interrupted');
        expect(rows[1]).toMatchObject({ capture: 'pending', checkpoint: false });
      }
      if (engine !== 'throwing') {
        if (scenario === 'leased') await expect.poll(() => existsSync(join(fixture.info.dataDir, 'result-held')), { timeout: 15_000 }).toBe(true);
        // MAIN :37509: the next real reader sees one complete capture, including native deferral.
        await api('POST', route, { threadId: target.threadId, text: 'Read the terminal fixture.' });
        await expect.poll(() => trace().some(row => row.step === 'read'), { timeout: 15_000 }).toBe(true);
        const read = trace().find(row => row.step === 'read');
        expect(read.rows).toEqual([{ status: 'complete', checkpoint: true, coverage: expect.any(String) }]);
        const coverage = JSON.parse(read.rows[0].coverage);
        expect(coverage.throughByte).toBe(coverage.totalBytes);
        if (scenario === 'leased') {
          await expect.poll(() => trace().find(row => row.step === 'late')?.error, { timeout: 15_000 }).toBe('STALE_MEMORY_LEASE');
        }
      }
    } finally { await fixture.close(); }
  }, 90_000);
}
