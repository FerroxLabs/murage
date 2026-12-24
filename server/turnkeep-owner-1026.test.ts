// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-turnkeep (MAIN-RULING 2026-12-16T04:10:04Z on :32376, SEAN RULING 1.0.20 revokekeep, shipped in 1.0.25 685e4130ed): a remembered
// detail that is forgotten, corrected or changed while the owner's own direct turn runs never stops that turn or its answer. The store is
// off (MURAGE_MEMCORE unset, as 1.0.26 ships). Through the shipped HTTP door on a started server the engine calls
// POST /api/internal/memory/{save,get,propose-correction} with its turn's own memory credential.
// R1 the turn corrects the memory it read; H1 two corrections in one turn (two reads; one read of both); R2 the owner forgets a memory the
// turn holds; R3 a Forget of another held memory after the turn's own correction; R4 one read of two memories then a correction of one;
// R5 a Forget of the corrected memory after the turn's own correction. Each: the turn's replies are answered (no 409, no refusal row), the
// correction is saved, and the forgotten or corrected words are not returned again, not in a stored reply and not in the next prompt.
// Both orders of the revoke's marks are forced: "early" (every mark lands inline with the revoke) and "late" (the marker runner is held).
// Controls (a malformed held receipt still refuses this turn; other audiences keep their refusal) are in ledger-refusal-server.test.ts.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { LEDGER_REFUSAL_LINE } from './ledger-refusal-line.ts';

// the memories the engine saves, quoting the owner's short words ("amber noted", "green fixed"); the owner never types these sentences,
// so a later prompt can only carry them from memory
const WORDS: Record<string, string> = {
  green: 'The fixture keeps green ledgers.', amber: 'The fixture keeps amber cards.', violet: 'The fixture keeps violet pens.',
  teal: 'The fixture keeps teal cups.', rose: 'The fixture keeps rose maps.', plum: 'The fixture keeps plum maps.',
  lime: 'The fixture keeps lime jars.', tan: 'The fixture keeps tan bowls.', ruby: 'The fixture keeps ruby bowls.',
  coral: 'The fixture keeps coral bowls.', jade: 'The fixture keeps jade bowls.',
};
const FIXES: Record<string, string> = {
  green: 'The fixture keeps grey ledgers.', teal: 'The fixture keeps navy cups.', rose: 'The fixture keeps gold maps.', lime: 'The fixture keeps sand jars.',
  tan: 'The fixture keeps sand bowls.', ruby: 'The fixture keeps wine bowls.', coral: 'The fixture keeps shell bowls.', jade: 'The fixture keeps moss bowls.',
};

describe.each(['early', 'late'])('turnkeep order %s', order => {
  let fixture: VerificationServer;
  let headers: Record<string, string>;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const resultsPath = () => join(fixture.info.dataDir, 'turnkeep-1026.jsonl');
  const results = (): Array<{ turn: string; op: string; status: number; hit?: boolean; result: any }> =>
    existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];

  beforeAll(async () => {
    const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
    // the engine's script: the turn's name is the marker typed last (the turn's text also carries the conversation's earlier lines)
    const replacement = `void (async () => {
      const env = turn.integrations?.memory?.env;
      const dir = process.env.MURAGE_DATA_DIR, file = savePath.join(dir, 'turnkeep-1026.jsonl');
      const said = String(turn.text);
      const names = ${JSON.stringify(['green', 'amber', 'violet', 'teal', 'rose', 'plum', 'lime', 'tan', 'ruby', 'coral', 'jade', 'grey', 'again', 'hold', 'holdnext', 'mixed', 'mixnext', 'bundle', 'bundlenext', 'limehold', 'limenext', 'split', 'pair'])};
      let name = 'other', at = -1;
      for (const one of names) { const i = said.lastIndexOf('TK-' + one + '.'); if (i > at) { at = i; name = one; } }
      const log = row => saveFs.appendFileSync(file, JSON.stringify({turn:name, ...row}) + '\\n');
      const rows = () => saveFs.existsSync(file) ? saveFs.readFileSync(file,'utf8').split('\\n').filter(Boolean).map(line => JSON.parse(line)) : [];
      const WORDS = ${JSON.stringify(WORDS)}, FIXES = ${JSON.stringify(FIXES)};
      // which memory words this turn's prompt carries (recall is the only way in: the owner never typed them)
      log({op:'prompt', status:0, result:{has:Object.entries(WORDS).filter(([, words]) => said.includes(words)).map(([key]) => key)}});
      try {
        if (!env) throw Error('fixture memory mount missing');
        const call = async (path, body) => {
          for (let tries = 1;; tries++) {
            const response = await fetch(new URL('/api/internal/memory/' + path, env.MURAGE_HARNESS_URL), {
              method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body)});
            const text = await response.text();
            let result = null; try { result = JSON.parse(text); } catch { result = {raw: text.slice(0, 200)}; }
            if (response.status !== 409 || tries >= 120 || !/pending/i.test(text)) return {status: response.status, result};
            await new Promise(resolve => setTimeout(resolve, 250));
          }
        };
        const key = op => 'turnkeep-1026-' + op + '-' + turnId.replace(/[^A-Za-z0-9_-]/g,'');
        const saved = turn => rows().find(row => row.turn === turn && row.op === 'save')?.result?.candidateId;
        const read = async (op, id) => { const out = await call('get', {handles:[{id, version:1}]}); log({op, status:out.status, hit:out.status === 200 && out.result?.records?.[0]?.id === id, result:{text:out.result?.records?.[0]?.text ?? null, error:out.result?.error ?? null, raw:out.result?.raw ?? null}}); return out; };
        const readBoth = async (a, b) => { const out = await call('get', {handles:[{id:saved(a), version:1}, {id:saved(b), version:1}]}); log({op:'get-both', status:out.status, hit:out.status === 200 && out.result?.records?.length === 2, result:{raw:out.result?.raw ?? null}}); };
        const fix = async (op, of) => { const words = FIXES[of]; const out = await call('propose-correction', {id:saved(of), version:1, replacement:words, evidence:[{quote:of + ' fixed'}], idempotencyKey:key(op)}); log({op, ...out}); return out; };
        const wait = async tag => {
          saveFs.writeFileSync(savePath.join(dir, 'turnkeep-' + tag + '.waiting'), '');
          for (let n = 0; n < 240 && !saveFs.existsSync(savePath.join(dir, 'turnkeep-' + tag + '.go')); n++) await new Promise(resolve => setTimeout(resolve, 250));
        };
        if (WORDS[name]) { const words = WORDS[name]; log({op:'save', ...await call('save', {text:words, evidence:[{quote:name + ' noted'}], idempotencyKey:key('save')})}); }
        if (name === 'grey') { await read('get-before', saved('green')); await fix('correct', 'green'); await read('get-old', saved('green')); }
        if (name === 'again') await read('get-old', saved('green'));
        if (name === 'hold') { await read('get-before', saved('amber')); await wait('hold'); await read('get-after', saved('amber')); }
        if (name === 'mixed') {
          await read('get-violet', saved('violet')); await read('get-teal', saved('teal'));
          const fixed = await fix('correct', 'teal'); await read('get-new', fixed.result?.candidateId);
          await wait('mixed'); await read('get-after', fixed.result?.candidateId); await read('get-forgotten', saved('violet'));
        }
        if (name === 'bundle') { await readBoth('rose', 'plum'); const fixed = await fix('correct', 'rose'); await read('get-new', fixed.result?.candidateId); }
        if (name === 'bundlenext') await read('get-old', saved('rose'));
        if (name === 'limehold') {
          await read('get-lime', saved('lime')); const fixed = await fix('correct', 'lime'); await read('get-new', fixed.result?.candidateId);
          await wait('limehold'); await read('get-after', fixed.result?.candidateId);
        }
        if (name === 'split') {
          await read('get-a', saved('tan')); await read('get-b', saved('ruby'));
          await fix('correct', 'tan'); const second = await fix('correct2', 'ruby'); await read('get-new', second.result?.candidateId);
        }
        if (name === 'pair') { await readBoth('coral', 'jade'); await fix('correct', 'coral'); await fix('correct2', 'jade'); }
      } catch (error) { log({op:'error', status:-1, result:{error:String(error)}}); }
      log({op:'done', status:0, result:{memcore: process.env.MURAGE_MEMCORE ?? null}});
      emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'memory script done ' + name,threadId:turn.threadId,turnId});
      active.delete(turn.threadId);
      emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
    })(); return;`;
    const { MURAGE_MEMCORE: _storeFlag, ...storeOff } = process.env;
    fixture = await launchVerificationServer(storeOff, undefined, { instrumentationSource: `
      const fs = await import('node:fs'); const path = await import('node:path');
      const {registerHooks} = await import('node:module');
      registerHooks({load(url, context, next) {
        if (url.endsWith('/server/memory/memory-revocation.ts')) {
          // the order of the revoke's marks: "early" finishes every revoke inline, "late" holds the marker runner for the whole run
          const hold = "async function tick(): Promise<void> {\\n  if (ticking) return;";
          const inline = "export const INLINE_REVOCATION = { rows: 256, ms: 8 };";
          let source = fs.readFileSync(new URL(url), 'utf8');
          for (const anchor of [hold, inline]) if (source.split(anchor).length !== 2) throw new Error('order fixture anchor moved: ' + anchor);
          source = ${JSON.stringify(order)} === 'early'
            ? source.replace(inline, "export const INLINE_REVOCATION = { rows: 1000000000, ms: 1000000000 };")
            : source.replace(hold, hold + "\\n  if (__fixtureFs.existsSync(__fixturePath.join(process.env.MURAGE_DATA_DIR, 'revocation-held'))) { setTimeout(() => void tick(), 100); return; }")
                .replace(inline, "export const INLINE_REVOCATION = { rows: 256, ms: 0 };") + "\\nimport * as __fixtureFs from 'node:fs'; import * as __fixturePath from 'node:path';\\n";
          fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'order-applied'), ${JSON.stringify(order)});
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
      if (${JSON.stringify(order)} === 'late') fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'revocation-held'), 'held');
      const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
      const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.turnkeep = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
    headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
  }, 120000);
  afterAll(async () => { await fixture?.close(); });

  type Bot = { id: string; threadId: string };
  const busyOf = async (one: Bot) => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === one.id)?.busy === true;
  const turnRows = async (turn: string) => {
    try { await expect.poll(() => results().some(row => row.turn === turn && row.op === 'done'), { timeout: 90000 }).toBe(true); }
    catch (error) { throw new Error(`setup: the ${turn} turn's engine script did not finish; rows=${JSON.stringify(results())}`, { cause: error }); }
    const rows = results().filter(row => row.turn === turn);
    return (op: string) => { const row = rows.find(entry => entry.op === op); return row ? { status: row.status, hit: row.hit, result: row.result } : rows.find(entry => entry.op === 'error') ?? null; };
  };
  const sendTo = async (one: Bot, text: string) => expect((await api('POST', `/api/bots/${one.id}/messages`, { threadId: one.threadId, text })).status).toBe(202);
  const freed = (one: Bot, what: string) => expect.poll(() => busyOf(one), { timeout: 30000, message: what }).toBe(false);
  const ledgerRefusals = () => readFileSync(fixture.info.logPath, 'utf8').split('\n').filter(line => line.includes('[memory] ledger refusal cause=')).length;
  const savedId = (turn: string) => results().find(row => row.turn === turn && row.op === 'save')!.result.candidateId as string;
  const successor = (id: string) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try { return db.prepare("SELECT state,text FROM memory_records WHERE supersedes_id=? ORDER BY rowid DESC LIMIT 1").get(id) as { state: string; text: string } | undefined; }
    finally { db.close(); }
  };
  const freshBot = async (name: string): Promise<Bot> => {
    const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'turnkeep', model: 'late-1' } });
    expect(created.status).toBe(201);
    expect((await raiseLevel(api, created.body.bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
    return created.body.bot;
  };
  const saveIn = async (one: Bot, turn: string) => {
    await sendTo(one, `Remember this: ${turn} noted. TK-${turn}.`);
    expect((await turnRows(turn))('save'), `setup: the ${turn} save`).toMatchObject({ status: 200, result: { state: 'active' } });
    await freed(one, `setup: the ${turn} turn ended`);
  };
  const forget = async (turn: string) =>
    expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: savedId(turn) })).status, `setup: the owner forgets ${turn}`).toBe(200);
  const release = async (tag: string) => {
    await expect.poll(() => existsSync(join(fixture.info.dataDir, `turnkeep-${tag}.waiting`)), { timeout: 60000, message: `setup: the ${tag} turn waits` }).toBe(true);
  };
  const go = (tag: string) => writeFileSync(join(fixture.info.dataDir, `turnkeep-${tag}.go`), '');
  // the turn answered: no refusal row in the owner's chat, the engine's reply is stored, and no stored line carries the given words
  const answered = async (one: Bot, turn: string, gone: readonly string[], what: string) => {
    await freed(one, `${what}: the turn ends and frees the bot`);
    const shown = (await api('GET', `/api/threads/${one.threadId}/messages?limit=200`)).body.messages as Array<{ text?: string }>;
    expect.soft(shown.filter(message => message.text === LEDGER_REFUSAL_LINE).length, `${what}: no refusal row`).toBe(0);
    expect.soft(shown.some(message => message.text === `memory script done ${turn}`), `${what}: the turn's answer is stored`).toBe(true);
    for (const key of gone) expect.soft(shown.filter(message => String(message.text ?? '').includes(WORDS[key]!)).length, `${what}: no stored line carries ${key}`).toBe(0);
  };
  const nextPrompt = async (one: Bot, turn: string, gone: readonly string[], what: string) => {
    await sendTo(one, `Anything new? TK-${turn}.`);
    const next = await turnRows(turn);
    for (const key of gone) expect.soft(next('prompt')?.result?.has ?? [], `${what}: the next prompt does not carry ${key}`).not.toContain(key);
    await freed(one, `${what}: the next turn ends`);
  };

  it('setup: the store is off', async () => {
    const one = await freshBot('Store flag fixture');
    await saveIn(one, 'green');
    expect(results().find(row => row.turn === 'green' && row.op === 'done')?.result?.memcore ?? null, 'setup: MURAGE_MEMCORE unset in the server').toBeNull();
    expect(readFileSync(join(fixture.info.dataDir, 'order-applied'), 'utf8'), 'setup: the order fixture applied').toBe(order);
    (globalThis as any)[`turnkeep-${order}-grey`] = one;
  }, 300000);

  it('R1 the owner\'s own correction is answered, saved, and the old words never come back', async () => {
    const one = (globalThis as any)[`turnkeep-${order}-grey`] as Bot;
    const before = ledgerRefusals();
    await sendTo(one, 'Fix it: green fixed. TK-grey.');
    const grey = await turnRows('grey');
    expect(grey('get-before'), 'setup: the turn read the memory it corrects').toMatchObject({ status: 200, hit: true });
    expect(grey('correct'), 'R1 the correction\'s own reply is answered').toMatchObject({ status: 200, result: { state: 'active' } });
    expect(grey('get-old')?.result?.text ?? null, 'R1 the old words are not returned again').toBeNull();
    expect(successor(savedId('green')), 'R1 the correction is saved').toMatchObject({ state: 'active', text: FIXES.green });
    expect(ledgerRefusals() - before, 'R1 no ledger refusal').toBe(0);
    await answered(one, 'grey', ['green'], 'R1');
    await sendTo(one, 'Again. TK-again.');
    expect((await turnRows('again'))('get-old')?.result?.text ?? null, 'R1 the old words are not returned in a later turn').toBeNull();
    expect.soft((await turnRows('again'))('prompt')?.result?.has ?? [], 'R1 the next prompt does not carry the old words').not.toContain('green');
    await freed(one, 'R1 the later turn ends');
  }, 300000);

  it('H1 two corrections in one turn, two reads: both answered and saved', async () => {
    const splitter = await freshBot('Two reads fixture');
    await saveIn(splitter, 'tan'); await saveIn(splitter, 'ruby');
    const before = ledgerRefusals();
    await sendTo(splitter, 'Fix both: tan fixed, ruby fixed. TK-split.');
    const split = await turnRows('split');
    expect(split('get-a'), 'setup: the turn read A').toMatchObject({ status: 200, hit: true });
    expect(split('get-b'), 'setup: the turn read B').toMatchObject({ status: 200, hit: true });
    expect(split('correct'), 'H1 two reads: the 1st correction is answered').toMatchObject({ status: 200, result: { state: 'active' } });
    expect(split('correct2'), 'H1 two reads: the 2nd correction is answered').toMatchObject({ status: 200, result: { state: 'active' } });
    expect(split('get-new'), 'H1 two reads: the turn goes on').toMatchObject({ status: 200, hit: true, result: { text: FIXES.ruby } });
    expect(successor(savedId('tan')), 'H1 two reads: the 1st correction is saved').toMatchObject({ state: 'active', text: FIXES.tan });
    expect(successor(savedId('ruby')), 'H1 two reads: the 2nd correction is saved').toMatchObject({ state: 'active', text: FIXES.ruby });
    expect(ledgerRefusals() - before, 'H1 two reads: no ledger refusal').toBe(0);
    await answered(splitter, 'split', ['tan', 'ruby'], 'H1 two reads');
  }, 300000);

  it('H1 two corrections in one turn, one read of both: both answered and saved', async () => {
    const before = ledgerRefusals();
    const pairer = await freshBot('One read fixture');
    await saveIn(pairer, 'coral'); await saveIn(pairer, 'jade');
    await sendTo(pairer, 'Fix both: coral fixed, jade fixed. TK-pair.');
    const pair = await turnRows('pair');
    expect(pair('get-both'), 'setup: one read returned both').toMatchObject({ status: 200, hit: true });
    expect(pair('correct'), 'H1 one read: the 1st correction is answered').toMatchObject({ status: 200, result: { state: 'active' } });
    expect(pair('correct2'), 'H1 one read: the 2nd correction is answered').toMatchObject({ status: 200, result: { state: 'active' } });
    expect(successor(savedId('coral')), 'H1 one read: the 1st correction is saved').toMatchObject({ state: 'active', text: FIXES.coral });
    expect(successor(savedId('jade')), 'H1 one read: the 2nd correction is saved').toMatchObject({ state: 'active', text: FIXES.jade });
    expect(ledgerRefusals() - before, 'H1 no ledger refusal').toBe(0);
    await answered(pairer, 'pair', ['coral', 'jade'], 'H1 one read');
  }, 300000);

  it('R2 a Forget from the Memory screen while the turn holds the memory: the turn answers and the words never come back', async () => {
    const holder = await freshBot('Held memory fixture');
    await saveIn(holder, 'amber');
    const before = ledgerRefusals();
    await sendTo(holder, 'Hold it. TK-hold.');
    await release('hold');
    await forget('amber');
    go('hold');
    const hold = await turnRows('hold');
    expect(hold('get-before'), 'setup: the turn read the memory').toMatchObject({ status: 200, hit: true });
    // answered, not refused: the read of the forgotten memory is the route's own unavailable answer (500 MEMORY_RECORD_UNAVAILABLE, as
    // scopememo-booted-1026-api.test.ts:155 reads it on a started server), never the consuming writer's 409 refusal
    expect(hold('get-after'), 'R2 the turn\'s next memory reply is answered, not refused').toMatchObject({ status: 500, hit: false, result: { text: null, error: 'MEMORY_RECORD_UNAVAILABLE' } });
    expect(ledgerRefusals() - before, 'R2 no ledger refusal').toBe(0);
    await answered(holder, 'hold', ['amber'], 'R2');
    await nextPrompt(holder, 'holdnext', ['amber'], 'R2');
  }, 300000);

  it('R3 a Forget of another held memory after the turn\'s own correction: the turn answers', async () => {
    const mixer = await freshBot('Mixed revoke fixture');
    await saveIn(mixer, 'violet'); await saveIn(mixer, 'teal');
    const before = ledgerRefusals();
    await sendTo(mixer, 'Fix one: teal fixed. TK-mixed.');
    await release('mixed');
    await forget('violet');
    go('mixed');
    const mixed = await turnRows('mixed');
    expect(mixed('get-violet'), 'setup: the turn read the memory forgotten next').toMatchObject({ status: 200, hit: true });
    expect(mixed('correct'), 'R3 the own correction is answered').toMatchObject({ status: 200, result: { state: 'active' } });
    expect(mixed('get-after'), 'R3 the turn\'s reply after the Forget is answered').toMatchObject({ status: 200, hit: true, result: { text: FIXES.teal } });
    expect(mixed('get-forgotten')?.result?.text ?? null, 'R3 the forgotten words are not returned').toBeNull();
    expect(successor(savedId('teal')), 'R3 the correction is saved').toMatchObject({ state: 'active', text: FIXES.teal });
    expect(ledgerRefusals() - before, 'R3 no ledger refusal').toBe(0);
    await answered(mixer, 'mixed', ['violet', 'teal'], 'R3');
    await nextPrompt(mixer, 'mixnext', ['violet', 'teal'], 'R3');
  }, 300000);

  it('R4 one read of two memories, then the correction of one: answered, and the old words never come back', async () => {
    const bundler = await freshBot('Bundle fixture');
    await saveIn(bundler, 'rose'); await saveIn(bundler, 'plum');
    const before = ledgerRefusals();
    await sendTo(bundler, 'Fix it: rose fixed. TK-bundle.');
    const bundle = await turnRows('bundle');
    expect(bundle('get-both'), 'setup: one read returned both').toMatchObject({ status: 200, hit: true });
    expect(bundle('correct'), 'R4 the correction is answered').toMatchObject({ status: 200, result: { state: 'active' } });
    expect(bundle('get-new'), 'R4 the turn goes on').toMatchObject({ status: 200, hit: true, result: { text: FIXES.rose } });
    expect(successor(savedId('rose')), 'R4 the correction is saved').toMatchObject({ state: 'active', text: FIXES.rose });
    expect(ledgerRefusals() - before, 'R4 no ledger refusal').toBe(0);
    await answered(bundler, 'bundle', ['rose'], 'R4');
    await sendTo(bundler, 'Again. TK-bundlenext.');
    const next = await turnRows('bundlenext');
    expect(next('get-old')?.result?.text ?? null, 'R4 the old words are not returned in a later turn').toBeNull();
    expect.soft(next('prompt')?.result?.has ?? [], 'R4 the next prompt does not carry the old words').not.toContain('rose');
    await freed(bundler, 'R4 the next turn ends');
  }, 300000);

  it('R5 a Forget of the corrected memory after the turn\'s own correction: the turn answers', async () => {
    const keeper = await freshBot('Forget after approval fixture');
    await saveIn(keeper, 'lime');
    const before = ledgerRefusals();
    await sendTo(keeper, 'Fix it: lime fixed. TK-limehold.');
    await release('limehold');
    await forget('lime');
    go('limehold');
    const hold = await turnRows('limehold');
    expect(hold('correct'), 'setup: the own correction is answered').toMatchObject({ status: 200, result: { state: 'active' } });
    // answered, not refused: the corrected memory rests on the one the owner forgot (readable.ts derivation ancestry), so the read is the
    // route's own unavailable answer, as in R2, never the consuming writer's 409 refusal
    expect(hold('get-after'), 'R5 the turn\'s reply after the Forget is answered, not refused').toMatchObject({ status: 500, hit: false, result: { text: null, error: 'MEMORY_RECORD_UNAVAILABLE' } });
    expect(ledgerRefusals() - before, 'R5 no ledger refusal').toBe(0);
    await answered(keeper, 'limehold', ['lime'], 'R5');
    await nextPrompt(keeper, 'limenext', ['lime'], 'R5');
  }, 300000);
});
