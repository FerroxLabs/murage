// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// PEERS 6 (q1024-memsupersede): a memory can carry an `until`; past it the fact is no longer recalled as current (not by the bot's
// memory_search, not in the turn's remembered context) and it stays readable as history. Before it, the remembered line says
// "until <day>". Through the real bot tool routes on a started server (the fake engine of memsearch-withdrawn-slot-1024-api): the
// engine's turn calls /api/internal/memory/save with `until`, as the bot's memory_save tool does. A build without `until` refuses the
// field; the engine then saves the same fact with no end date (what a bot on such a build does), so the plan keeps being recalled.
// Owner: q1024-memsupersede. No command text is executed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
const resultsPath = () => join(fixture.info.dataDir, 'memsupersede-results.jsonl');
const results = (): Array<Record<string, any>> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const plan = (value: Record<string, unknown>) => writeFileSync(join(fixture.info.dataDir, 'memsupersede-plan.json'), JSON.stringify(value));

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // "find it": the bot's memory_search, current and historical. "just answer": what the turn was given (system, memory frame, prompt).
  // Any other turn saves the owner's own line with the plan's `until` (only "capture is still pending", the queue, is asked again);
  // a 400 for the field itself is answered by saving the same words without it.
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const call = async (route, body) => {
      const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
      return { status: response.status, result: await response.json().catch(() => null) };
    };
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'memsupersede-results.jsonl');
    const plan = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memsupersede-plan.json'), 'utf8'));
    if (String(turn.text).includes('find it')) {
      const current = await call('/api/internal/memory/search', { query: plan.query, limit: 5 });
      const history = await call('/api/internal/memory/search', { query: plan.query, limit: 5, historical: true });
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'find', current, history }) + '\\n');
    } else if (String(turn.text).includes('correct it')) {
      let correction, tries = 0, untilRefused = false;
      for (;;) {
        tries++;
        correction = await call('/api/internal/memory/propose-correction', { id: plan.id, version: plan.version, replacement: plan.replacement, evidence: [{ quote: plan.quote }], idempotencyKey: 'memsupersede-fix-' + turnId.replace(/[^A-Za-z0-9_-]/g,''), ...(untilRefused ? {} : {until: plan.until}) });
        if (correction.status === 400 && !untilRefused && /until|INVALID_MEMORY_ARGUMENTS/.test(JSON.stringify(correction.result))) { untilRefused = true; continue; }
        if (correction.status !== 409 || tries >= 120) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'correction', tries, untilRefused, ...correction }) + '\\n');
    } else if (String(turn.text).includes('just answer')) {
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'answer', memory: String(turn.system ?? '') + '\\n' + JSON.stringify(turn.memoryContext ?? null) + '\\n' + String(turn.text ?? '') }) + '\\n');
    } else {
      const words = plan.words;
      let saved, tries = 0, untilRefused = false;
      for (;;) {
        tries++;
        saved = await call('/api/internal/memory/save', {text:words, evidence:[{quote:words}], idempotencyKey:'memsupersede-' + turnId.replace(/[^A-Za-z0-9_-]/g,''), ...(untilRefused ? {} : {until: plan.until})});
        if (saved.status === 400 && !untilRefused && /until|INVALID_MEMORY_ARGUMENTS/.test(JSON.stringify(saved.result))) { untilRefused = true; continue; }
        if (saved.status !== 409 || tries >= 120) break;
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'save', text: words, tries, untilRefused, ...saved }) + '\\n');
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memsupersede-results.jsonl'),JSON.stringify({kind:'error',status:-1,result:{error:String(error)}}) + '\\n'); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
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
    cfg.instances.memsupersede = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

async function bot(name: string) {
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'memsupersede', model: 'late-1' } });
  expect(created.status).toBe(201);
  const made = created.body.bot;
  expect((await raiseLevel(api, made.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  return async (text: string) => {
    const before = results().length;
    expect((await api('POST', `/api/bots/${made.id}/messages`, { threadId: made.threadId, text })).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    await expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === made.id)?.busy === true, { timeout: 30000 }).toBe(false);
    return results()[before]!;
  };
}
/** The saved record's own remembered line ("- m<n> (<attribution>; fact...) "<text>"", the frame may arrive JSON-escaped). The same words
 * also reach the turn as this thread's own conversation (the transcript, its captured source and checkpoint lines): those are the chat,
 * not the saved memory, and are not this row. */
const factLine = (memory: unknown, start: string) => new RegExp(`- m\\d+ \\([^)\\n]*; fact(?:; [^)\\n]*)?\\) \\\\?"${start}`).test(String(memory));
const hitIds = (answer: any) => (answer?.result?.hits ?? []).map((hit: any) => String(hit.id));

it('W-UNTIL-EXPIRY a memory saved with `until` is found by the bot before it, and after it is not found as current, only as history', async () => {
  const say = await bot('Memsupersede expiry fixture');
  const words = 'The fixture review meeting is on Friday in the amber room.';
  const until = Date.now() + 30_000;
  plan({ words, query: 'fixture review meeting', until: new Date(until).toISOString() });
  const saved = await say(words);
  expect(saved, 'setup: the save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  const id = String(saved.result.candidateId);
  // control, before the until: the bot's search finds it and the turn is given it
  const frameBefore = await say('Please just answer: when is the fixture review meeting?');
  const before = await say('Please find it: when is the review meeting?');
  expect({ search: hitIds(before.current).includes(id), frame: factLine(frameBefore.memory, 'The fixture review meeting') }, 'setup: recalled before its until').toEqual({ search: true, frame: true });
  await expect.poll(() => Date.now() > until + 1000, { timeout: 60000, interval: 500 }).toBe(true);
  const after = await say('Please find it again: when is the review meeting?');
  expect({ searched: hitIds(after.current).includes(id), history: hitIds(after.history).includes(id) },
    `after its until (untilRefused=${String(saved.untilRefused)})`).toEqual({ searched: false, history: true });
}, 300000);

it('W-UNTIL-LABEL a remembered line with an until says "until <day>"', async () => {
  const say = await bot('Memsupersede label fixture');
  const words = 'The fixture exam is on the third, in the green hall.';
  const until = new Date(Date.now() + 3 * 86_400_000);
  const day = `${until.getFullYear()}-${String(until.getMonth() + 1).padStart(2, '0')}-${String(until.getDate()).padStart(2, '0')}`;
  plan({ words, query: 'fixture exam green hall', until: day });
  const saved = await say(words);
  expect(saved, 'setup: the save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  const frame = await say('Please just answer: where is the fixture exam on the third?');
  const label = until.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(until.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) });
  // the frame line: "- m<n> (<attribution>; <kind>; until <day>) "<text>"" (the memory frame may arrive JSON-escaped)
  const labelled = new RegExp(`- m\\d+ \\([^)\\n]*; until ${label}\\) \\\\?"The fixture exam`);
  expect({ remembered: String(frame.memory).includes('in the green hall'), label: labelled.test(String(frame.memory)) }, `the remembered line (untilRefused=${String(saved.untilRefused)})`).toEqual({ remembered: true, label: true });
}, 300000);

it('W-UNTIL-FRAME past its until a memory is not in the turn\'s remembered context; the same fact ending later is', async () => {
  // A line already shown in a thread is not shown there again, so the row is the FIRST turn after the save, in two bots: one fact
  // ends in 20 s (the turn runs after that), the control's in 30 days. Nothing was disclosed in either thread before it.
  const words = 'The fixture dentist visit is on Tuesday at the blue clinic.';
  const ending = await bot('Memsupersede frame fixture'), control = await bot('Memsupersede frame control');
  const until = Date.now() + 20_000;
  plan({ words, query: 'fixture dentist visit', until: new Date(until).toISOString() });
  const saved = await ending(words);
  expect(saved, 'setup: the save with until').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  plan({ words, query: 'fixture dentist visit', until: new Date(Date.now() + 30 * 86_400_000).toISOString() });
  const kept = await control(words);
  expect(kept, 'setup: the control save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  await expect.poll(() => Date.now() > until + 1000, { timeout: 60000, interval: 500 }).toBe(true);
  const shownControl = await control('Please just answer: when is the fixture dentist visit?');
  expect(factLine(shownControl.memory, 'The fixture dentist'), 'setup: the control fact is remembered on the first turn').toBe(true);
  const shown = await ending('Please just answer: when is the fixture dentist visit?');
  expect(factLine(shown.memory, 'The fixture dentist'), `past its until, not remembered (untilRefused=${String(saved.untilRefused)})`).toBe(false);
}, 300000);

it('W-UNTIL-CORRECTION a correction with `until` dates the replaced version (history, never current) and itself ends at its until', async () => {
  const say = await bot('Memsupersede correction fixture');
  const words = 'The fixture standup is at nine in the copper room.';
  plan({ words, query: 'fixture standup copper room' });
  const saved = await say(words);
  expect(saved, 'setup: the save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  const old = String(saved.result.candidateId);
  const quote = 'The fixture standup is at ten in the copper room.';
  const until = Date.now() + 25_000;
  plan({ words, query: 'fixture standup copper room', id: old, version: 1, replacement: quote, quote, until: new Date(until).toISOString() });
  const proposed = await say(`Please correct it: ${quote}`);
  expect(proposed, 'setup: the correction').toMatchObject({ kind: 'correction', status: 200 });
  const corrected = String(proposed.result.candidateId);
  // a correction held for the owner is kept by the owner on the Memory screen (its own route)
  if (proposed.result.state === 'candidate') expect((await api('POST', '/api/memory/action', { action: 'approve', id: corrected, version: 1 })).status, 'setup: the owner keeps it').toBe(200);
  const before = await say('Please find it: when is the standup?');
  expect({ corrected: hitIds(before.current).includes(corrected), old: hitIds(before.current).includes(old), oldHistory: hitIds(before.history).includes(old) },
    'setup: the correction is current and the replaced version is history').toEqual({ corrected: true, old: false, oldHistory: true });
  await expect.poll(() => Date.now() > until + 1000, { timeout: 60000, interval: 500 }).toBe(true);
  const after = await say('Please find it again: when is the standup?');
  expect({ corrected: hitIds(after.current).includes(corrected), old: hitIds(after.current).includes(old), history: hitIds(after.history).includes(corrected) && hitIds(after.history).includes(old) },
    `after the correction's until (untilRefused=${String(proposed.untilRefused)})`).toEqual({ corrected: false, old: false, history: true });
}, 300000);

it('W-UNTIL-OWNER-EDIT an owner edit of a memory with `until` keeps its end: past it the edited words are not current either', async () => {
  const say = await bot('Memsupersede edit fixture');
  const words = 'The fixture lunch is on Thursday at the pine table.';
  const until = Date.now() + 20_000;
  plan({ words, query: 'fixture lunch pine table', until: new Date(until).toISOString() });
  const saved = await say(words);
  expect(saved, 'setup: the save').toMatchObject({ kind: 'save', status: 200, result: { state: 'active' } });
  const id = String(saved.result.candidateId);
  // the owner edits it on the Memory screen (its own route): the edited words are version 2
  expect((await api('POST', '/api/memory/action', { action: 'correct', id, version: 1, text: 'The fixture lunch is on Thursday at the pine table, at noon.' })).status, 'setup: the owner edit').toBe(200);
  const before = await say('Please find it: when is the fixture lunch?');
  expect((before.current?.result?.hits ?? []).some((hit: any) => String(hit.id) === id && Number(hit.version) === 2), 'setup: the edited version is current').toBe(true);
  await expect.poll(() => Date.now() > until + 1000, { timeout: 60000, interval: 500 }).toBe(true);
  const after = await say('Please find it again: when is the fixture lunch?');
  expect(hitIds(after.current).includes(id), `after its until, the edit is not current (untilRefused=${String(saved.untilRefused)})`).toBe(false);
}, 300000);
