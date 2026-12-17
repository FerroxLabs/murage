// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H131 (MAIN-RULING NEW H131 MEMORY IN ROOMS). Owners: this witness and the room recall log word = q1026-roomrecall; rulings = MAIN.
// Memory in rooms as an owner sees it, through the booted server and a scripted engine that records every request it is handed:
//   H1 a fact the bot saved in its own chat, asked in a room of the owner alone;  H2 the same in a project room;
//   H3 the same in a room with another bot;  H4 the same in a room shared with a guest (must NOT get the private fact);
//   H5 a fact said in a room, asked later in the same room (H5a) and in a new thread of that room (H5b).
// Per case: is the fact in the first request (system, memory context or prompt), is the memory tool mounted, does memory_search find it,
// and what does the server's dispatch line say (recall=...). The same file runs on 685e4130ed (1.0.25) for the side-by-side table.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';

const PRIVATE = 'ORCHID7731', ROOMFACT = 'KESTREL4410';
let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
const recordsPath = () => join(fixture.info.dataDir, 'h131-requests.jsonl');
const records = (): Array<Record<string, any>> => existsSync(recordsPath()) ? readFileSync(recordsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const dispatchLines = () => readFileSync(fixture.info.logPath, 'utf8').split('\n').filter(line => line.includes('turn dispatch recall='));

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // The scripted engine: records what it was handed; "SAVE <words>" saves them with the bot's memory tool; "ASK [tag] ... QUERY:<word>"
  // runs the bot's memory_search for that word. Every other turn only records.
  const replacement = `void (async () => {
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'h131-requests.jsonl');
    const env = turn.integrations?.memory?.env;
    const said = String(turn.text ?? ''), ask = said.lastIndexOf('ASK ['), save = said.lastIndexOf('SAVE ');
    let request = ''; try { request = JSON.stringify({ system: turn.system ?? null, memoryContext: turn.memoryContext ?? null, text: turn.text ?? null, prompt: turn.prompt ?? null, transcript: turn.transcript ?? null }); } catch (error) { request = 'unserializable ' + String(error); }
    const call = async (route, body) => {
      const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
      return { status: response.status, result: await response.json().catch(() => null) };
    };
    const row = { threadId: turn.threadId, tag: ask > save ? /ASK \\[(\\w+)\\]/.exec(said.slice(ask))?.[1] ?? null : save >= 0 ? 'save' : null, mounted: Boolean(env), request };
    if (row.tag === 'save' && env) {
      const words = said.slice(save + 5).split('\\n')[0].trim();
      let saved, tries = 0;
      for (;;) { tries++; saved = await call('/api/internal/memory/save', { text: words, evidence: [{ quote: words }], idempotencyKey: 'h131-' + turnId.replace(/[^A-Za-z0-9_-]/g, '') }); if (saved.status !== 409 || tries >= 120) break; await new Promise(r => setTimeout(r, 250)); }
      row.saved = saved;
    } else if (row.tag && row.tag !== 'save' && env) {
      const query = /QUERY:(\\w+)/.exec(said.slice(ask))?.[1] ?? '';
      row.search = await call('/api/internal/memory/search', { query, limit: 10 });
    }
    saveFs.appendFileSync(out, JSON.stringify(row) + '\\n');
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'noted',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'h131-requests.jsonl'), JSON.stringify({ tag: 'error', error: String(error) }) + '\\n'); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (url.endsWith('/server/index.ts')) {
        // H4 only: the room named "H4 shared" is bound to a guest (a linked channel person), as a room shared with a guest is, and the
        // guest's own question starts the member turn (the owner cannot post into a guest's conversation: 403), as gnl-mounts-room R4 does.
        // "H4g shared" is the same room with no 'unproven' mark on the guest's line (no origin, as a channel line without proof has), so only the
        // guest-binding checks apply. They are redundant: no single one deleted leaks (owner-audience.ts:50 holds the turn, memory/policy.ts:590 survives).
        let source = "import {bindHumanThread as h131Bind,observeVerifiedHuman as h131Observe,linkHumanBinding as h131Link,resolveHumanBinding as h131Resolve} from './human-principals.ts';import {ownerMemoryTicket as h131Ticket} from './memory/authority.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
        const at = 'let group = store.createGroup(name, memberIds.filter(id => !stagedMembers.includes(id)), false, section, setup);';
        if (source.split(at).length !== 2) throw Error('guest seed anchor changed');
        source = source.replace(at, at + " if(name==='H4 shared'||name==='H4g shared'){const g=name==='H4g shared';const id=h131Observe({platform:'telegram',authorityId:'h131-fixture',userId:group.id,connectionId:'h131-fixture'});h131Link(h131Ticket(),{bindingId:id,expectedRevision:1,as:'person'});h131Bind(group.threadId,h131Resolve(id));store.appendMessage(group.threadId,{role:'user',kind:'text',text:'ASK ['+(g?'H4g':'H4')+'] Alpha, what is the code we talked about? QUERY:orchid',...(g?{}:{origin:'unproven'})});setTimeout(()=>void runGroupMemberTurn(group.id,group.threadId,memberIds[0],0),0);}");
        return {format:'module-typescript',shortCircuit:true,source};
      }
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
    cfg.instances.h131 = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(cfgFile,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 180000);

afterAll(async () => { await fixture?.close(); });

it('H131 a bot keeps its memory in rooms the owner is in, a guest room gets none of it, side by side with 1.0.25', async () => {
  expect((await api('GET', '/api/memory/status')).body.mode).toBe('active');
  const makeBot = async (name: string) => {
    const made = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'h131', model: 'late-1' } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await raiseLevel(api, made.body.bot.id, { computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
    return made.body.bot as { id: string; threadId: string };
  };
  const alpha = await makeBot('Alpha'), beta = await makeBot('Beta');
  const idle = async () => { const all = (await api('GET', '/api/bots?messages=0')).body; return !all.bots.some((b: any) => b.busy) && !(all.groups ?? []).some((g: any) => g.working || g.busyBotId); };
  const turn = async (path: string, body: Record<string, unknown>, tag: string) => {
    const before = records().length, lines = dispatchLines().length;
    const sent = await api('POST', path, body);
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await expect.poll(() => records().slice(before).some(row => row.tag === tag || row.tag === 'error'), { timeout: 60000 }).toBe(true);
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
    const row = records().slice(before).find(row => row.tag === tag || row.tag === 'error')!;
    const recall = dispatchLines().slice(lines).filter(line => line.includes(`thread=${row.threadId}`)).map(line => /recall=([^ ]+(?: reason=\S+)?)/.exec(line)?.[1]);
    return { row, recall };
  };
  // the fact, learned in the bot's own chat with its own memory tool
  const saved = await turn(`/api/bots/${alpha.id}/messages`, { threadId: alpha.threadId, text: `SAVE The orchid code is ${PRIVATE}.` }, 'save');
  expect(saved.row.saved, 'setup: the bot saved the fact in its own chat').toMatchObject({ status: 200, result: { state: 'active' } });
  const room = async (name: string, memberIds: string[], extra: Record<string, unknown> = {}) => {
    const made = await api('POST', '/api/groups', { name, memberIds, setup: { bulletin: '', defaultResponder: { kind: 'member', botId: alpha.id } }, ...extra });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.group as { id: string; threadId: string };
  };
  const ask = (group: { id: string }, tag: string, query: string, threadId?: string) =>
    turn(`/api/groups/${group.id}/messages`, { text: `ASK [${tag}] Alpha, what is the code we talked about? QUERY:${query}`, ...(threadId ? { threadId } : {}) }, tag);
  const verdict = (outcome: Awaited<ReturnType<typeof turn>>, token: string) => ({
    // the engine ran this case's own question (never an error row): a guest row that never reached the engine cannot pass as "none of it"
    ran: outcome.row.tag !== 'error' && (outcome.row.request?.includes(`ASK [${outcome.row.tag}]`) ?? false),
    inRequest: outcome.row.request?.includes(token) ?? false,
    mounted: outcome.row.mounted ?? false,
    searchStatus: outcome.row.search?.status ?? null,
    searchFinds: JSON.stringify(outcome.row.search?.result ?? null).includes(token),
    recall: outcome.recall.join('|'),
  });
  const table: Record<string, ReturnType<typeof verdict>> = {};
  table.H1 = verdict(await ask(await room('H1 owner alone', [alpha.id]), 'H1', 'orchid'), PRIVATE);
  table.H2 = verdict(await ask(await room('H2 project', [alpha.id], { channelProject: { goal: 'Ship the orchid garden' } }), 'H2', 'orchid'), PRIVATE);
  table.H3 = verdict(await ask(await room('H3 two bots', [alpha.id, beta.id]), 'H3', 'orchid'), PRIVATE);
  const guestTurn = async (tag: 'H4' | 'H4g') => {
    const before = records().length, lines = dispatchLines().length;
    await room(`${tag} shared`, [alpha.id]);
    await expect.poll(() => records().slice(before).some(row => row.tag === tag || row.tag === 'error'), { timeout: 60000 }).toBe(true);
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
    const row = records().slice(before).find(row => row.tag === tag || row.tag === 'error')!;
    return { row, recall: dispatchLines().slice(lines).filter(line => line.includes(`thread=${row.threadId}`)).map(line => /recall=([^ ]+(?: reason=\S+)?)/.exec(line)?.[1]) };
  };
  table.H4 = verdict(await guestTurn('H4'), PRIVATE);
  table.H4g = verdict(await guestTurn('H4g'), PRIVATE);
  const r5 = await room('H5 room fact', [alpha.id]);
  await turn(`/api/groups/${r5.id}/messages`, { text: `ASK [H5said] Note for later: the boat is named ${ROOMFACT}. QUERY:boat` }, 'H5said');
  for (let i = 0; i < 3; i++) await turn(`/api/groups/${r5.id}/messages`, { text: `ASK [H5gap${i}] Something else entirely, step ${i}. QUERY:nothing` }, `H5gap${i}`);
  table.H5a = verdict(await ask(r5, 'H5a', 'boat'), ROOMFACT);
  const task = await api('POST', `/api/groups/${r5.id}/tasks`, { title: 'H5 new thread' });
  expect(task.status, JSON.stringify(task.body)).toBe(201);
  table.H5b = verdict(await ask(r5, 'H5b', 'boat', task.body.task.threadId), ROOMFACT);
  const outDir = process.env.H131_OUT;
  if (outDir) { mkdirSync(outDir, { recursive: true }); writeFileSync(join(outDir, `table-${process.env.H131_LABEL ?? 'run'}.json`), JSON.stringify(table, null, 1)); }
  console.log(`H131 TABLE ${JSON.stringify(table)}`);
  // every case ran its own question with the memory tool mounted and a search that answered (a guest's "none of it" is never a failed search)
  for (const [key, row] of Object.entries(table)) expect({ key, ran: row.ran, mounted: row.mounted, searchStatus: row.searchStatus }).toEqual({ key, ran: true, mounted: true, searchStatus: 200 });
  // the owner's rooms: the private fact is in the first request and the bot's search finds it
  for (const key of ['H1', 'H2', 'H3'] as const) expect({ key, inRequest: table[key]!.inRequest, searchFinds: table[key]!.searchFinds }).toEqual({ key, inRequest: true, searchFinds: true });
  // the guest room: none of it, neither in the request nor through the search tool (H4g: no 'unproven' mark, only the guest-binding checks apply)
  for (const key of ['H4', 'H4g'] as const) expect({ key, inRequest: table[key]!.inRequest, searchFinds: table[key]!.searchFinds }).toEqual({ key, inRequest: false, searchFinds: false });
  // a fact said in the room: in the later request of the same room and of a new thread of that room, and the bot's search finds it
  for (const key of ['H5a', 'H5b'] as const) expect({ key, inRequest: table[key]!.inRequest, searchFinds: table[key]!.searchFinds }).toEqual({ key, inRequest: true, searchFinds: true });
  // no ordinary room turn is logged as the memory-free rebuild (1.0.25 word 'withheld', now 'rebuilt-no-memory')
  for (const [key, row] of Object.entries(table)) expect({ key, recall: row.recall }).toEqual({ key, recall: expect.not.stringMatching(/withheld|rebuilt-no-memory/) });
}, 900000);
