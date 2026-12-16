// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Witness owner: cl-forgetsib2 (ported from cl-forgetsib1 089211d085). Code owner of the rule under test (server/memory/revoke-commit.ts
// seedForgetSupport, the forget-kept line mark; server/memory/deny-read.ts denyLookup, the human-line verdict; server/room-transcript.ts
// roomTranscriptForTurn): q1024-memfinal and q1024-memforget; ruling owner: MAIN.
//
// W-FORGETSIB-ROOM. The owner says two disjoint things in ONE room message, the bot saves each as its own memory, and the owner forgets one
// of them on the Memory screen's route. The next turn of the SAME room is then given the room transcript. On 1.0.25 (685e4130ed) the owner
// line came back whole, the forgotten fact's words included, in the room replay (turn.text). MAIN ruling 2026-12-13 (MC63 PRIVACY): the
// 1.0.26 behaviour withholds the WHOLE owner line (fail closed); no sub-line redaction. The kept sibling stays in memory and is only not
// replayed from that line ("chats are not changed" is what the owner sees, not what the engine is sent: _small/fd-forgetkill5-ARB.md).
// The control: a message with ONE saved fact, forgotten the same way in the same room, is withheld.
// The memfinal witness (memfinal-1024-api W-SIB) asks from a different thread, so it never reads this line.
// Synthetic fixture text only; loopback server, no network or credentials. No command text is executed.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
const resultsPath = () => join(fixture.info.dataDir, 'forgetsib-results.jsonl');
const results = (): Array<Record<string, any>> =>
  existsSync(resultsPath()) ? readFileSync(resultsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const plan = (value: Record<string, unknown>) => writeFileSync(join(fixture.info.dataDir, 'forgetsib-plan.json'), JSON.stringify(value));
const store = <T>(work: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=10000'); return work(db); } finally { db.close(); }
};

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // A plan with saves: the turn saves each of them from the owner's line. A plan with a query: the turn writes down the prompt it was given
  // (system, memory frame, text, each as the engine received it) and makes the bot's memory_search with that query and memory_get of the
  // plan's handles (the forgotten record and its sibling). The plan decides, not the turn's text.
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const call = async (route, body) => {
      const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(body) });
      return { status: response.status, result: await response.json().catch(() => null) };
    };
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'forgetsib-results.jsonl');
    const plan = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'forgetsib-plan.json'), 'utf8'));
    if (typeof plan.query === 'string') {
      const parts = { system: String(turn.system ?? ''), memoryContext: JSON.stringify(turn.memoryContext ?? null), text: String(turn.text ?? '') };
      // only "capture is still pending" (409, the queue) is asked again, as for the save
      let search, get;
      for (let tries = 0; tries < 120; tries++) { search = await call('/api/internal/memory/search', { query: plan.query, limit: 10 }); if (search.status !== 409) break; await new Promise(resolve => setTimeout(resolve, 250)); }
      for (let tries = 0; tries < 120; tries++) { get = await call('/api/internal/memory/get', { handles: plan.handles }); if (get.status !== 409) break; await new Promise(resolve => setTimeout(resolve, 250)); }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'answer', threadId: turn.threadId, parts, search, get }) + '\\n');
    } else {
      const saved = [];
      for (const [n, words] of plan.saves.entries()) {
        let one, tries = 0;
        for (;;) {
          tries++;
          one = await call('/api/internal/memory/save', {text:words, evidence:[{quote:words}], idempotencyKey:'forgetsib-' + n + '-' + turnId.replace(/[^A-Za-z0-9_-]/g,'')});
          if (one.status !== 409 || tries >= 120) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        saved.push(one);
      }
      saveFs.appendFileSync(out, JSON.stringify({ kind: 'save', threadId: turn.threadId, saved }) + '\\n');
    }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'done',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'forgetsib-results.jsonl'),JSON.stringify({kind:'error',status:-1,result:{error:String(error)}}) + '\\n'); }); return;`;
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
    cfg.instances.forgetsib = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 120000);

afterAll(async () => { await fixture?.close(); });

describe('W-FORGETSIB-ROOM: a forgotten fact saved beside a kept sibling from ONE owner room message does not come back in that room', () => {
  it.skipIf(process.platform !== 'linux')('W-FORGETSIB-ROOM the next turn of the same room is not given the forgotten fact\'s words (control: a single-fact message forgotten the same way is withheld)', async () => {
    const created = await api('POST', '/api/bots', { name: 'Forgetsib fixture', modelSelection: { instanceId: 'forgetsib', model: 'late-1' } });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
    const room = (await api('POST', '/api/groups', { name: 'Forgetsib room', memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } })).body.group as { id: string; threadId: string };
    expect(room?.threadId, 'setup: the room with the bot').toBeTruthy();
    const say = async (text: string) => {
      const before = results().length;
      expect((await api('POST', `/api/groups/${room.id}/messages`, { text })).status).toBe(202);
      await expect.poll(() => results().length, { timeout: 150000 }).toBe(before + 1);
      await expect.poll(async () => { const state = (await api('GET', '/api/bots?messages=0')).body.groups.find((group: any) => group.id === room.id); return Boolean(state?.working || state?.busyBotId); }, { timeout: 30000 }).toBe(false);
      return results()[before]!;
    };
    const SOLO = 'The room fixture marker heron5150 means the loft key.';
    const GONE = 'The room fixture marker plover6604 means the cellar code.', SIB = 'The room fixture marker wren7712 means the attic lamp.';
    // control: one fact from one owner room message
    plan({ saves: [SOLO] });
    const solo = await say(`Please remember this note. ${SOLO}`);
    expect(solo.saved?.map((one: any) => [one.status, one.result?.state]), `setup: the single save is active: ${JSON.stringify(solo)}`).toEqual([[200, 'active']]);
    // the case: two disjoint facts from ONE owner room message
    plan({ saves: [GONE, SIB] });
    const pair = await say(`Please remember these notes. ${GONE} ${SIB}`);
    expect(pair.saved?.map((one: any) => [one.status, one.result?.state]), `setup: both saves are active: ${JSON.stringify(pair)}`).toEqual([[200, 'active'], [200, 'active']]);
    expect([solo.threadId, pair.threadId], 'setup: both saves ran in the room').toEqual([room.threadId, room.threadId]);
    const soloId = String(solo.saved[0].result.candidateId);
    const [goneId, sibId] = pair.saved.map((one: any) => String(one.result.candidateId));
    const sources = store(db => db.prepare('SELECT DISTINCT source_id AS id FROM memory_evidence WHERE record_id IN (?,?)').all(goneId, sibId).map(row => String(row.id)));
    expect(sources.length === 1 && sources[0]!.startsWith(`message:${room.threadId}:`), `setup: the pair rests on one owner message of the room: ${JSON.stringify(sources)}`).toBe(true);
    // the owner forgets the single fact and ONE of the pair on the Memory screen's own route, and the Forget's background work finishes
    expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: soloId })).status, 'setup: the control Forget was accepted').toBe(200);
    expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: goneId })).status, 'setup: the Forget was accepted').toBe(200);
    await expect.poll(() => store(db => Number(db.prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state NOT IN ('done','undone')").get()!.n)), { timeout: 120000, interval: 250, message: 'setup: the Forget walks are done' }).toBe(0);
    const marks = store(db => db.prepare('SELECT reason FROM memory_deny_point WHERE thread_id=? ORDER BY lsn').all(room.threadId).map(row => String(row.reason)));
    expect(marks.includes('forget-kept'), `setup: the pair's line carries the forget-kept mark: ${JSON.stringify(marks)}`).toBe(true);
    // the next turn of the SAME room
    plan({ query: 'Which room marker did I give you for the cellar code and the attic lamp?', handles: [{ id: goneId, version: 1 }, { id: sibId, version: 1 }] });
    const next = await say('Please just answer: what do you remember about me?');
    expect(next.kind, `setup: the next room turn ran: ${JSON.stringify(next).slice(0, 300)}`).toBe('answer');
    expect(next.threadId, 'setup: the next turn is the same room').toBe(room.threadId);
    const parts = next.parts as Record<'system' | 'memoryContext' | 'text', string>, frame = `${parts.system}\n${parts.memoryContext}\n${parts.text}`;
    const hits = JSON.stringify(next.search?.result?.hits ?? []), got = JSON.stringify(next.get?.result ?? null);
    const near = (word: string) => { const at = frame.indexOf(word); return at < 0 ? '' : JSON.stringify(frame.slice(Math.max(0, at - 200), at + 80)); };
    // measured, not asserted (MC63 RULING 1): whether the stored source text of the pair's line still holds the forgotten words (a sibling keeps it)
    const sourceText = store(db => Number(db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id=? AND payload LIKE '%plover6604%'").get(sources[0]!)!.n));
    const seen = { search: next.search?.status, hits: (next.search?.result?.hits ?? []).length, get: next.get?.status, sibInPrompt: frame.includes('wren7712'), sibInSearch: hits.includes('wren7712'), sibInGet: got.includes('wren7712'), goneInSourceText: sourceText };
    console.log(`MEASURE ${JSON.stringify(seen)}`);
    // memory_search and memory_get answer 401 in this room turn (cl-forgetsib1 ALERT, every version): measured above, not asserted
    const reached = (word: string) => ({ system: parts.system.includes(word), memoryContext: parts.memoryContext.includes(word), text: parts.text.includes(word) });
    const none = { system: false, memoryContext: false, text: false };
    // control: the single forgotten fact's line is withheld, and its words reach the engine's input by no part
    expect(reached('heron5150'), `control: the single forgotten fact is withheld ${JSON.stringify(seen)} ${near('heron5150')}`).toEqual(none);
    expect(parts.text.includes('Please remember this note.'), `control: the single-fact owner line is withheld from the room replay ${near('Please remember this note.')}`).toBe(false);
    // the witness: the forgotten fact of the pair reaches the engine by no part (the room prompt / room replay, the system text, the memory frame)
    expect(reached('plover6604'), `the forgotten fact of the pair reaches the next room turn ${JSON.stringify(seen)} ${near('plover6604')}`).toEqual(none);
    // MAIN ruling 2026-12-13: the pair's owner line is withheld WHOLE from the room replay (no sub-line redaction keeps the sibling's words there)
    expect(parts.text.includes('Please remember these notes.') || parts.text.includes('wren7712'), `the pair's owner line is withheld whole from the room replay ${near('Please remember these notes.')}`).toBe(false);
  }, 420000);
});
