// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 q1025-recall-owner W-SEQ (ASTRA e0650a8333 High, MAIN-RULING local-memory-budget), through the shipped HTTP door on a started server.
// The owner turn's hydration limit counts recall's own work (search.ts ownerClock), which ends inside the turn's recall wait
// (recall-budget.ts withRecallBudget). The overlapped bundle was waited for that way, but the two sequential builds of the dispatch step
// (index.ts: a resumed turn with no early bundle to take, and the build after a session reset when the early one was given up) awaited
// recall with no wait at all: a read that does not come back held the owner's turn as long as it took. Here the early bundle is given up
// (a fixture flag) and a hydration read takes 20 s: the owner's turn must go out within the wait, with the skipped line, on both paths.
// One row per site (SITES.md). No command text is executed.
// r6 (review Mediums M2/r5): each site also gets a row for a direct turn that is not the owner's own work (outside input, handed in as
// webhook-triggered, as fence-pending-turn-api does; a real webhook needs the ingress stack): MAIN-RULING local-memory-budget holds every
// direct turn to the same wait. "Late" is now measured against the same turn built with the read free, not against STALL_MS.
// r7 (r5 self-review Medium): the server runs with its turn trace on (MURAGE_TURN_TRACE=1), and the stalled turn's own lines are read back:
// the resumed site's memory.bundle span says "skipped", not "ok" (index.ts:19497), and the [memory] turn line counts the recall wait
// once (awaitRecall's pre.async("recall") is the one timer; an outer span of the same name made it the wait twice plus the fallback).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { RECALL_WAIT_MS } from './memory/recall-budget.ts';

const STALL_MS = 20000;
let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
const resultsPath = () => join(fixture.info.dataDir, 'recall-owner-seq-results.jsonl');
const ownerWorkPath = () => join(fixture.info.dataDir, 'recall-owner-seq-owner');
const ownerWorkOf = (threadId: string): boolean | undefined => existsSync(ownerWorkPath()) ? readFileSync(ownerWorkPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.threadId === threadId).pop()?.owner : undefined;
const results = (): Array<Record<string, any>> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // A turn whose text says "just answer" records what memory the turn was given and whether it resumed its session; any other turn saves
  // the owner's own line once.
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'recall-owner-seq-results.jsonl');
    const searchFor = [...String(turn.text).matchAll(/just search: ([^\\n]*)/g)].pop(); // the latest line (the text replays the thread)
    if (searchFor) {
      const response = await fetch(new URL('/api/internal/memory/search', env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify({query:searchFor[1]}) });
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'search', status: response.status, result: await response.json().catch(() => null) }) + '\\n');
    } else if (String(turn.text).includes('just answer')) {
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'answer', resumed: typeof turn.resumeCursor === 'string' && turn.sessionReset !== true, memory: String(turn.system ?? '') + '\\n' + JSON.stringify(turn.memoryContext ?? null) + '\\n' + String(turn.text ?? '') }) + '\\n');
    } else {
      const words = String(turn.text).includes('repainted') ? 'On 2023/05/23 I repainted the shed.' : 'The fixture keeps green ledgers.';
      let saved, tries = 0;
      for (;;) {
        tries++;
        const response = await fetch(new URL('/api/internal/memory/save', env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify({text:words, evidence:[{quote:words}], idempotencyKey:'recall-owner-hold-' + turnId.replace(/[^A-Za-z0-9_-]/g,'')}) });
        saved = { status: response.status, result: await response.json().catch(() => null) };
        if (saved.status !== 409 || tries >= 120) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'save', ...saved }) + '\\n');
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'recall-owner-seq-results.jsonl'),JSON.stringify({kind:'error',result:{error:String(error)}}) + '\\n'); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.MURAGE_TURN_TRACE = '1'; // r7: the turn trace on in the server (turn-trace.ts reads it at each turn), as the timing rig runs it
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    // while the force file exists, the dispatch step finds no early bundle to take (as when it was cancelled), so it builds in sequence
    globalThis.__seqForce = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'recall-owner-seq-force'));
    // while the stall file exists, a hydration read, once it has read its slice, takes STALL_MS before it comes back (it does not look at the clock)
    let stallFrom;
    globalThis.__seqStall = () => { if (!fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'recall-owner-seq-stall'))) { stallFrom = undefined; return false; } stallFrom ??= performance.now(); return performance.now() - stallFrom < ${STALL_MS}; };
    const tails = ['      if(at<survivors.length)await releaseLoop();\\n    }\\n', '      if(at<survivors.length){await yieldTurn();options.signal?.throwIfAborted();}\\n    }\\n'];
    // each stalled read writes one line when it comes back: whether the build it belongs to was aborted by then
    globalThis.__seqStallEnd = (aborted) => fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'recall-owner-seq-ends'), (aborted ? 'aborted' : 'running') + '\\n');
    const stall = '    if(globalThis.__seqStall()){while(globalThis.__seqStall())await new Promise(resolve=>setTimeout(resolve,25));globalThis.__seqStallEnd(options.signal?.aborted===true);}\\n';
    const take = '  take(): Promise<T> | undefined {\\n';
    // while the outside file names a thread, a direct turn there is handed in as outside input (webhook-triggered), not the owner's own work
    globalThis.__seqOutside = (threadId) => { const file = path.join(process.env.MURAGE_DATA_DIR, 'recall-owner-seq-outside'); return fs.existsSync(file) && fs.readFileSync(file, 'utf8') === threadId; };
    const entry = '  const threadId = opts?.threadId ?? defaultThreadId(profile);';
    // each direct turn writes whether the server took it as the owner's own work (index.ts ownerMayKeepPending), so a row proves its audience
    globalThis.__seqOwnerWork = (threadId, owner) => fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'recall-owner-seq-owner'), JSON.stringify({ threadId, owner }) + '\\n');
    const ownerWork = '    const ownerMayKeepPending = directOwnerAudience && (directHumanInput !== undefined || directOwnerWork);';
    registerHooks({load(url, context, next) {
      if (url.endsWith('/memory/search.ts')) { const source = fs.readFileSync(new URL(url),'utf8'); const tail = tails.find(candidate => source.split(candidate).length === 2); if (!tail) throw Error('stall fixture anchor changed'); return {format:'module-typescript',shortCircuit:true,source:source.replace(tail, tail + stall)}; }
      if (url.endsWith('/server/early-bundle.ts')) { const source = fs.readFileSync(new URL(url),'utf8'); if (source.split(take).length !== 2) throw Error('force fixture anchor changed'); return {format:'module-typescript',shortCircuit:true,source:source.replace(take, take + '    if ((globalThis as any).__seqForce()) { this.spent = true; return undefined; }\\n')}; }
      if (url.endsWith('/server/index.ts')) { const source = fs.readFileSync(new URL(url),'utf8'); if (source.split(entry).length !== 2 || source.split(ownerWork).length !== 2) throw Error('outside fixture anchor changed'); return {format:'module-typescript',shortCircuit:true,source:source.replace(entry, entry + ' if((globalThis as any).__seqOutside(threadId))opts={...opts,automationSource:"webhook"};').replace(ownerWork, ownerWork + ' (globalThis as any).__seqOwnerWork(threadId, ownerMayKeepPending);')}; }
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
    cfg.instances.seqreset = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    cfg.instances.seqresume = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_PLAIN_SESSION:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

// one row per sequential build site of the dispatch step (SITES.md r4)
for (const row of [
  { site: 'the build after a session reset (no session to resume)', instanceId: 'seqreset', resumed: false, outside: false },
  { site: 'a resumed turn with no early bundle', instanceId: 'seqresume', resumed: true, outside: false },
  { site: 'the build after a session reset (no session to resume)', instanceId: 'seqreset', resumed: false, outside: true },
  { site: 'a resumed turn with no early bundle', instanceId: 'seqresume', resumed: true, outside: true },
]) {
  const who = row.outside ? 'a direct turn of outside input (not the owner\'s own work)' : 'an owner turn';
  it(`W-SEQ ${row.site}: ${who} whose recall read does not come back goes out within the recall wait`, async () => {
    const created = await api('POST', '/api/bots', { name: `Recall owner seq ${row.instanceId}${row.outside ? ' outside' : ''}`, modelSelection: { instanceId: row.instanceId, model: 'late-1' } });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
    const say = async (text: string): Promise<Record<string, any> & { skipped: number; tookMs: number; log: string[] }> => {
      const before = results().length, logFrom = readFileSync(fixture.info.logPath, 'utf8').length, sent = performance.now();
      expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
      await expect.poll(() => results().length, { timeout: 90000, interval: 100 }).toBe(before + 1);
      const tookMs = performance.now() - sent;
      await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true, { timeout: 30000 }).toBe(false);
      const log = readFileSync(fixture.info.logPath, 'utf8').slice(logFrom).split('\n');
      return { ...results()[before]!, tookMs, log, skipped: log.filter(line => line.includes('memory recall skipped') && line.includes(`thread=${bot.threadId}`)).length };
    };
    // r4 review M3: a pinned owner identity record, so the stalled turn is shown to keep its pins and identity, not only to be on time
    const identity = await api('POST', '/api/memory/action', { action: 'identity-write', botId: bot.id, kind: 'character-canon', key: `seq-${row.instanceId}`, expectedVersion: 0, basis: 'fiction', audience: 'owner-private', text: 'The seq fixture keeps a blue garden gate.' });
    expect(identity.status, 'setup: the identity record').toBe(200);
    expect((await api('POST', '/api/memory/action', { action: 'pin', id: identity.body.id, version: identity.body.version, pinned: true })).status, 'setup: the pin').toBe(200);
    const pinned = (memory: string) => memory.includes('The seq fixture keeps a blue garden gate.');
    const recalled = (memory: string) => /^- m\d+ \([^)\n]*\) "The fixture keeps green ledgers\."$/m.test(memory);
    expect(await say('The fixture keeps green ledgers.'), 'setup: the save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
    await expect.poll(async () => recalled((await say('Please just answer: which ledgers?')).memory), { timeout: 60000, interval: 500 }).toBe(true);
    writeFileSync(join(fixture.info.dataDir, 'recall-owner-seq-force'), '');
    if (row.outside) writeFileSync(join(fixture.info.dataDir, 'recall-owner-seq-outside'), bot.threadId);
    try {
      // control: built in sequence with the read free, the owner's turn carries the recalled record on this path
      const free = await say('Please just answer once more: which ledgers?');
      expect({ resumed: free.resumed, carried: recalled(free.memory), pinned: pinned(free.memory), skipped: free.skipped }, 'setup: the sequential build on this path recalls').toEqual({ resumed: row.resumed, carried: true, pinned: true, skipped: 0 });
      writeFileSync(join(fixture.info.dataDir, 'recall-owner-seq-stall'), '');
      const stalled = await say('Please just answer again: which ledgers?');
      expect({ resumed: stalled.resumed, ownerWork: ownerWorkOf(bot.threadId) }, 'setup: the stalled turn took this path, as this audience').toEqual({ resumed: row.resumed, ownerWork: !row.outside });
      // late = held longer than the wait (plus slack for a loaded runner) beyond the same turn built with the read free; the read takes STALL_MS
      expect({ skipped: stalled.skipped, late: stalled.tookMs - free.tookMs >= RECALL_WAIT_MS + 5000, carried: recalled(stalled.memory) }, 'the turn is not held past the recall wait by a read that does not come back').toEqual({ skipped: 1, late: false, carried: false });
      expect(pinned(stalled.memory), 'the turn the recall wait gave up on still carries its pinned identity').toBe(true);
      // the build the wait gave up on is aborted, not left running: once the read comes back, every stalled build reports aborted
      rmSync(join(fixture.info.dataDir, 'recall-owner-seq-stall'), { force: true });
      const ends = () => existsSync(join(fixture.info.dataDir, 'recall-owner-seq-ends')) ? readFileSync(join(fixture.info.dataDir, 'recall-owner-seq-ends'), 'utf8').split('\n').filter(Boolean) : [];
      await expect.poll(() => ends().length, { timeout: 30000, interval: 100 }).toBeGreaterThan(0);
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(ends(), 'the given-up build was aborted').not.toContain('running');
      // r7: the stalled turn's own trace lines (turn-trace.ts: the received line carries the thread's opaque key, the rest its trace id);
      // the sequential build's memory.bundle span, not the early bundle's (index.ts:18736, overlapped=true), which the force fixture never takes
      const threadKey = createHash('sha256').update(bot.threadId).digest('hex').slice(0, 16);
      const traceIds = new Set(stalled.log.flatMap(line => line.match(new RegExp(`\\[turn-trace\\] id=(\\w+) phase=received .*threadKey=${threadKey}`))?.[1] ?? []));
      const spans = stalled.log.flatMap(line => { const hit = line.match(/\[turn-trace\] id=(\w+) phase=memory\.bundle (?!.*overlapped=true).*outcome=(\w+)/); return hit && traceIds.has(hit[1]!) ? [hit[2]] : []; });
      const turnLines = stalled.log.flatMap(line => { const hit = line.match(/\[memory\] turn .*\bpre=(\d+) recall=(\d+) recallMode=(\S+)/); return hit ? [{ pre: Number(hit[1]), recall: Number(hit[2]), mode: hit[3] }] : []; });
      expect({ traced: traceIds.size, turnLines: turnLines.map(line => line.mode) }, 'setup: the stalled turn wrote its trace and its one [memory] turn line').toEqual({ traced: 1, turnLines: ['skipped:budget'] });
      // the resumed site's memory.bundle span reports the build the wait gave up on as skipped (the reset site has no such span)
      if (row.resumed) expect(spans, 'the resumed build the wait gave up on is traced as skipped').toEqual(['skipped']);
      // the recall timer holds the wait once: at least the wait (it timed it), and never more than the whole pre-dispatch time it is part of
      expect({ timed: turnLines[0]!.recall >= RECALL_WAIT_MS - 5, once: turnLines[0]!.recall <= turnLines[0]!.pre }, `the recall wait is timed once (recall=${turnLines[0]!.recall} pre=${turnLines[0]!.pre})`).toEqual({ timed: true, once: true });
      // and the same site's free turn, whose build came back, is traced ok (a label fixed at "skipped" passes the stalled check above)
      const freeIds = new Set(free.log.flatMap(line => line.match(new RegExp(`\\[turn-trace\\] id=(\\w+) phase=received .*threadKey=${threadKey}`))?.[1] ?? []));
      const freeSpans = free.log.flatMap(line => { const hit = line.match(/\[turn-trace\] id=(\w+) phase=memory\.bundle (?!.*overlapped=true).*outcome=(\w+)/); return hit && freeIds.has(hit[1]!) ? [hit[2]] : []; });
      if (row.resumed) expect(freeSpans, 'the resumed build that came back is traced ok').toEqual(['ok']);
    } finally {
      rmSync(join(fixture.info.dataDir, 'recall-owner-seq-stall'), { force: true });
      rmSync(join(fixture.info.dataDir, 'recall-owner-seq-force'), { force: true });
      rmSync(join(fixture.info.dataDir, 'recall-owner-seq-ends'), { force: true });
      rmSync(join(fixture.info.dataDir, 'recall-owner-seq-outside'), { force: true });
    }
  }, 300000);
}
