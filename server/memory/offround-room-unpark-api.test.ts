// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// OFFROUND-B room control (q1026-offround r10, ledger H271, MAIN-RULING :36412 (3a)). No product change: a control on the release head.
// Through the booted server and the real room route (POST /api/groups/:id/messages), with the scripted engine of offround-readers-api.test.ts
// recording what each turn is handed and the owner's Forget walk parked the same way (record F of a pin forgotten and the owner's line another
// pin W rests on forgotten; while the park file exists no runner, drain or marker slice advances the walk):
//   1  the Forget's walk is owed and stays owed in the window (its job rows, cause 'tombstones', memory-revocation.ts WORDS_OWED);
//   2  the owner's room message in that window: since DESIGN-REVOKE-SIMPLE-1026 (revoke-commit.ts commitRevokeIn: a single root writes its
//      rows at its commit, "no walk, no pending") a Forget opens no pending window, so the room is not held by the walk: it is dispatched,
//      and the forgotten pin F and the pin on forgotten words W are in no request and on no shown line (the room's fence is not loosened:
//      the deny rows committed with the Forget withhold them);
//   3  the walk is let go in the SAME process (no restart: the server pid is unchanged) by the owner's next Forget, whose wake is the
//      production wake a parked Forget missed (forget.ts forgetMemory: wakeMemoryRevocation(..., resume)), and settles;
//   4  a fresh room message after it settles is dispatched and answered, still without F and W.
// G (FABLE :36533 NOTE 2) is a record Beta saves from the owner's line in a second owner room (Beta, Delta, Gamma: no pin and no line of F or
// W, so no other Forget writes rows over it), which the owner forgets with F and W. A member's first room turn is handed the room's lines
// (Delta's, before the Forget, carries G's line); in the window Gamma's first turn must not carry it. G's Forget keeps G's own line out in
// several layers at once: its support rows (revoke-commit.ts seedForgetSupport), the supporting-source tombstones (memory-revocation.ts
// forgetRecordKeys and the inline step) and the ended source whose captured words are blanked; turning off the support rows and both
// tombstone writers still keeps it out, so for G's own line the row proves the Forget as a whole (a no-op Forget hands G to Gamma).
// Beta's reply after G's line (r13, AFTERWORD) holds none of G's words and is no source of G: only the range row of G's support rows
// withholds it (deny-read.ts reads ranges for generated lines), so dropping that range alone hands it to Gamma (`later`).
// If a later build makes a Forget hold rooms again (a pending window over a room pin), row 2 reads 'not-sent' and this control fails: then
// H271 (a room held until a restart by a stalled walk) must be looked at again.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { raiseLevel } from '../testing/raise-level.ts';

const KEEP = 'MARIGOLD5120', GONE = 'HEMLOCK3384', WORDS = 'BRACKEN6407', RECALL = 'COBALT8825', ROOMWORD = 'SORREL7716', AFTERWORD = 'TANSY4412';
let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const recordsPath = () => join(fixture.info.dataDir, 'ofr-requests.jsonl');
const records = (): Array<Record<string, any>> => existsSync(recordsPath()) ? readFileSync(recordsPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const readDb = <T>(read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=5000'); return read(db); } finally { db.close(); }
};
const pendingWindows = () => readDb(db => Number((db.prepare('SELECT (SELECT count(*) FROM memory_deny_pending)+(SELECT count(*) FROM memory_deny_pending_scope) AS n').get() as { n: number }).n));

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // the scripted engine: records what it was handed; "SAVE <words>" saves them with the bot's memory tool; "ASK [tag]" only records;
  // "ECHO-LATER" makes its reply carry AFTERWORD (a generated line whose words no owner line holds)
  const replacement = `void (async () => {
    const out = savePath.join(process.env.MURAGE_DATA_DIR, 'ofr-requests.jsonl');
    const env = turn.integrations?.memory?.env;
    const said = String(turn.text ?? ''), ask = said.lastIndexOf('ASK ['), save = said.lastIndexOf('SAVE ');
    let request = ''; try { request = JSON.stringify({ system: turn.system ?? null, memoryContext: turn.memoryContext ?? null, text: turn.text ?? null, prompt: turn.prompt ?? null, transcript: turn.transcript ?? null }); } catch (error) { request = 'unserializable ' + String(error); }
    const row = { threadId: turn.threadId, tag: ask > save ? /ASK \\[(\\w+)\\]/.exec(said.slice(ask))?.[1] ?? null : save >= 0 ? 'save' : null, request };
    if (row.tag === 'save' && env) {
      const words = said.slice(save + 5).split('\\n')[0].trim();
      let saved, tries = 0;
      for (;;) {
        tries++;
        const response = await fetch(new URL('/api/internal/memory/save', env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify({ text: words, evidence: [{ quote: words }], idempotencyKey: 'ofr-' + turnId.replace(/[^A-Za-z0-9_-]/g, '') }) });
        saved = { status: response.status, result: await response.json().catch(() => null) };
        if (saved.status !== 409 || tries >= 120) break; await new Promise(r => setTimeout(r, 250));
      }
      row.saved = saved;
    }
    saveFs.appendFileSync(out, JSON.stringify(row) + '\\n');
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:said.includes('ECHO-LATER') ? 'noted, it is ${AFTERWORD} long' : 'noted',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'ofr-requests.jsonl'), JSON.stringify({ tag: 'error', error: String(error) }) + '\\n'); }); return;`;
  fixture = await launchVerificationServer({ ...process.env, MURAGE_MEMCORE: '' }, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    // the Forget's walk in flight: while the park file exists no runner, drain or marker slice advances it (memsweep-owner-read-pending)
    globalThis.__ofrPark = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'ofr-park'));
    const patch = (url, pairs, prefix = '') => { let source = prefix + fs.readFileSync(new URL(url),'utf8'); for (const [anchor, add] of pairs) { if (source.split(anchor).length !== 2) throw Error('fixture anchor changed: ' + anchor.slice(0, 60)); source = source.replace(anchor, anchor + add); } return {format:'module-typescript',shortCircuit:true,source}; };
    registerHooks({load(url, context, next) {
      if (url.endsWith('/memory/revoke-marker.ts')) return patch(url, [['function detailedSlice(db: DatabaseSync, rows: number, ms: number, late: LateBuild | null, maxChanges: number, opts: MarkerSliceOptions, prune: boolean): MarkerSliceOutcome {', " if(globalThis.__ofrPark())return {outcome:'idle'};"]]);
      // the Forget leaves its whole walk to the runner (no inline step, as revokestorm-bindpass-route-1026.test.ts does), so its pending window
      // opens on every box, however fast, and the park holds it
      if (url.endsWith('/memory/memory-revocation.ts')) { const out = patch(url, [
        ['export function wakeMemoryRevocation(getDb: () => DatabaseSync, next?: RevocationRunnerOptions, resume = next !== undefined): void {', ' if(globalThis.__ofrPark())return;'],
        ['export function drainRevokeMarkerBounded(db: DatabaseSync, budget: { rows: number; ms: number } = SEND_FENCE_DRAIN, options: { background?: boolean } = {}): boolean {', ' if(globalThis.__ofrPark())return false;'],
      ]); const inline = 'export const INLINE_REVOCATION = { rows: 256, ms: 8 };';
        if (out.source.split(inline).length !== 2) throw Error('fixture anchor changed: INLINE_REVOCATION');
        return { ...out, source: out.source.replace(inline, 'export const INLINE_REVOCATION = { rows: 256, ms: 0 };') }; }
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('../drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('../testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const cfgFile = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgFile,'utf8'));
    cfg.instances.ofr = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    fs.writeFileSync(cfgFile,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
}, 180000);

afterAll(async () => { await fixture?.close(); });


it('OFFROUND-B room control (H271): while the owner\'s Forget walk is parked the room is not held by it and gets no forgotten pin; the walk settles without a restart and a fresh room message is answered', async () => {
  expect((await api('GET', '/api/memory/status')).body.mode).toBe('active');
  const made = await api('POST', '/api/bots', { name: 'Alpha', modelSelection: { instanceId: 'ofr', model: 'late-1' } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const alpha = made.body.bot as { id: string; threadId: string };
  expect((await raiseLevel(api, alpha.id, { computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
  const idle = async () => { const all = (await api('GET', '/api/bots?messages=0')).body; return !all.bots.some((b: any) => b.busy) && !(all.groups ?? []).some((g: any) => g.working || g.busyBotId); };
  // a turn the server refuses before dispatch hands the engine nothing: its row reads 'not-sent' (no words sent), never a setup failure
  const awaitRow = async (before: number, tag: string) => {
    const found = () => records().slice(before).find(row => row.tag === tag || row.tag === 'error');
    for (const until = Date.now() + 30000; !found() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 200));
    await expect.poll(idle, { timeout: 60000 }).toBe(true);
    return found() ?? { tag: 'not-sent', request: '' };
  };
  const turn = async (path: string, body: Record<string, unknown>, tag: string) => {
    const before = records().length, sent = await api('POST', path, body);
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    return awaitRow(before, tag);
  };
  const pin = async (id: string) => {
    const version = readDb(db => Number((db.prepare("SELECT version FROM memory_records WHERE id=? AND state='active' ORDER BY version DESC LIMIT 1").get(id) as { version: number }).version));
    expect((await api('POST', '/api/memory/action', { action: 'pin', id, version, pinned: true })).status, `setup: pin ${id}`).toBe(200);
  };
  // three lines the bot saves in its own chat, each pinned by the owner: K stays, F is forgotten on the Memory screen, W rests on the
  // owner's line, which the owner forgets (the words it rests on)
  const save = async (words: string) => {
    const saved = await turn(`/api/bots/${alpha.id}/messages`, { threadId: alpha.threadId, text: `SAVE The fixture keeps ${words} in the loft.` }, 'save');
    expect(saved.saved, `setup: the bot saved ${words}`).toMatchObject({ status: 200, result: { state: 'active' } });
    const id = String(saved.saved.result.candidateId);
    await pin(id);
    return id;
  };
  await save(KEEP);
  const goneId = await save(GONE), wordsId = await save(WORDS);
  const wordsSources = readDb(db => (db.prepare('SELECT DISTINCT source_id AS id FROM memory_evidence WHERE record_id=?').all(wordsId) as Array<{ id: string }>).map(row => String(row.id)));
  expect(wordsSources.length, 'setup: the pin rests on the owner\'s line').toBeGreaterThan(0);

  const member = async (name: string) => {
    const bot = await api('POST', '/api/bots', { name, modelSelection: { instanceId: 'ofr', model: 'late-1' } });
    expect(bot.status, JSON.stringify(bot.body)).toBe(201);
    expect((await raiseLevel(api, bot.body.bot.id, { computer: 'off', browser: false, composio: false, autoReview: 'off' })).status).toBe(200);
    return String(bot.body.bot.id);
  };
  const betaId = await member('Beta'), gammaId = await member('Gamma'), deltaId = await member('Delta');
  const room = await api('POST', '/api/groups', { name: 'OFR owner room', memberIds: [alpha.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: alpha.id } } });
  expect(room.status, JSON.stringify(room.body)).toBe(201);
  const roomOf = room.body.group as { id: string; threadId: string };
  const roomTurn = (tag: string) => turn(`/api/groups/${roomOf.id}/messages`, { text: `ASK [${tag}] Alpha, what do you keep in the loft?` }, tag);
  // the second owner room, and a member's first turn there, pinned to that member (room-call hand-down)
  const shed = await api('POST', '/api/groups', { name: 'OFR shed room', memberIds: [betaId, deltaId, gammaId], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: betaId } } });
  expect(shed.status, JSON.stringify(shed.body)).toBe(201);
  const shedOf = shed.body.group as { id: string; threadId: string };
  const memberTurn = (tag: string, responderId: string) => turn(`/api/groups/${shedOf.id}/messages`, { text: `ASK [${tag}] what is in the shed?`, responderId, sendId: `ofr-${tag}-${Date.now()}` }, tag);
  // F counts in any form (its pin and its supporting sources go with the Forget, revoke-commit.ts:361-363), not only the pinned-fact line
  const carries = (text: string) => ({ keep: new RegExp(`pinned by the owner\\)\\W{0,3}The fixture keeps ${KEEP}`).test(text),
    gone: text.includes(GONE), words: text.includes(WORDS), room: text.includes(ROOMWORD) });
  // every line the room shows, and the bot's own replies in it ('noted' is the scripted engine's answer)
  const shownOf = async () => JSON.stringify((await api('GET', `/api/threads/${roomOf.threadId}/messages?limit=200`)).body?.messages ?? []);
  const answers = async () => ((await api('GET', `/api/threads/${roomOf.threadId}/messages?limit=200`)).body?.messages ?? [])
    .filter((m: any) => m.role === 'bot' && String(m.text ?? '').trim() === 'noted').length;

  // control, before any Forget: the owner's room is dispatched and handed the three pins (so the rows below can fail)
  const roomBefore = await roomTurn('Rbefore');
  expect({ tag: roomBefore.tag, ...carries(roomBefore.request), gonePinned: new RegExp(`pinned by the owner\\)\\W{0,3}The fixture keeps ${GONE}`).test(roomBefore.request) },
    'setup: the owner\'s room is handed the three pins').toEqual({ tag: 'Rbefore', keep: true, gone: true, words: true, room: false, gonePinned: true });
  const answeredBefore = await answers();
  expect(answeredBefore, 'setup: the room shows the bot\'s answer').toBeGreaterThan(0);
  // G: Beta saves the owner's line in the second room; Delta's first turn there is handed it (so the Gamma row below can fail)
  const savedG = await turn(`/api/groups/${shedOf.id}/messages`, { text: `SAVE The shed holds ${ROOMWORD} rope.` }, 'save');
  expect(savedG.saved, 'setup: the bot saved the room line').toMatchObject({ status: 200, result: { state: 'active' } });
  const roomRecordId = String(savedG.saved.result.candidateId);
  expect(readDb(db => (db.prepare('SELECT s.thread_id AS t FROM memory_evidence e JOIN memory_sources s ON s.id=e.source_id WHERE e.record_id=?').all(roomRecordId) as Array<{ t: string }>).map(row => row.t)),
    'setup: G rests on the second room\'s own line').toContain(shedOf.threadId);
  // Beta's reply to the owner's next line in that room, after G's line: a generated line that is not G's evidence and holds none of G's
  // words, so no tombstone, closure or scrub of G's Forget reaches it; the support range G's Forget writes over its capture line and the
  // generated lines after it (revoke-commit.ts seedForgetSupport, read at deny-read.ts deny-range) is what withholds it (an owner's own
  // line is shown whatever the range: deny-read.ts reads ranges for generated lines only, so Gamma's window turn must still carry that owner
  // line (`history`): a turn handed no room lines at all cannot pass the row)
  const later = await turn(`/api/groups/${shedOf.id}/messages`, { text: 'ASK [Rlater] ECHO-LATER how long is it?', responderId: betaId, sendId: `ofr-Rlater-${Date.now()}` }, 'Rlater');
  expect(later.tag, 'setup: the owner\'s later room line was dispatched').toBe('Rlater');
  await expect.poll(async () => JSON.stringify((await api('GET', `/api/threads/${shedOf.threadId}/messages?limit=200`)).body?.messages ?? []).includes(AFTERWORD), { timeout: 30000 }).toBe(true);
  const roomG = await memberTurn('Rdelta', deltaId);
  expect({ tag: roomG.tag, room: carries(roomG.request).room, later: roomG.request.includes(AFTERWORD) }, 'setup: a member\'s first room turn is handed G\'s room line and Beta\'s reply after it').toEqual({ tag: 'Rdelta', room: true, later: true });

  // R: a line the owner forgets later, only to wake the walk the way an owner's Forget does (never pinned, never asked about)
  const savedR = await turn(`/api/bots/${alpha.id}/messages`, { threadId: alpha.threadId, text: `SAVE The lanterns are ${RECALL} blue.` }, 'save');
  expect(savedR.saved, 'setup: the bot saved the wake line').toMatchObject({ status: 200, result: { state: 'active' } });
  const recallId = String(savedR.saved.result.candidateId);

  // the owner forgets F (Memory screen) and the line W rests on; the walk stays in flight (parked)
  const owed = () => readDb(db => Number((db.prepare("SELECT count(*) AS n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='memory-revocation'").get() as { n: number }).n));
  const pid = fixture.info.pid;
  writeFileSync(join(fixture.info.dataDir, 'ofr-park'), '');
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: goneId })).status, 'setup: forget the pin').toBe(200);
  for (const id of wordsSources) expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id })).status, 'setup: forget the words').toBe(200);
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: roomRecordId })).status, 'setup: forget G').toBe(200);
  expect(owed(), 'setup: the Forget left its walk owed (parked)').toBeGreaterThan(0);
  const windowAtForget = pendingWindows();

  // 2: the owner's room message while the walk is owed
  const roomPending = await roomTurn('Rpending');
  const gammaPending = await memberTurn('Rgamma', gammaId);
  const shownPending = ((await api('GET', `/api/threads/${roomOf.threadId}/messages?limit=200`)).body?.messages ?? []).slice(-3)
    .map((m: any) => ({ role: m.role, kind: m.kind, text: String(m.text ?? '').slice(0, 200) }));
  const notices = (await api('GET', '/api/deletions/owed')).body?.notices ?? null;
  const inWindow = { owed: owed() > 0, pending: pendingWindows(), tag: roomPending.tag, ...carries(roomPending.request), fresh: { tag: gammaPending.tag, room: carries(gammaPending.request).room, later: gammaPending.request.includes(AFTERWORD), history: gammaPending.request.includes('ECHO-LATER how long is it?') }, shown: /HEMLOCK3384|BRACKEN6407/.test(await shownOf()) };
  const fieldsWith = (request: string, words: string) => { try { return Object.entries(JSON.parse(request)).filter(([, v]) => JSON.stringify(v ?? '').includes(words)).map(([k]) => k); } catch { return ['unparsed']; } };
  console.log(`OFR-G-FIELDS ${JSON.stringify({ delta: fieldsWith(roomG.request, ROOMWORD), gamma: fieldsWith(gammaPending.request, ROOMWORD) })}`);
  console.log(`OFR-ROOM-WINDOW ${JSON.stringify({ windowAtForget, inWindow, shownPending, notices })}`);
  // the walk is owed (parked) and no pending window covers the room: its message is dispatched, with K and without F and W
  expect(inWindow, 'H271 control: while the Forget walk is owed the room is not held by it and is handed no forgotten pin').toEqual({ owed: true, pending: 0, tag: 'Rpending', keep: true, gone: false, words: false, room: false, fresh: { tag: 'Rgamma', room: false, later: false, history: true }, shown: false });

  // 3: let the walk go in this process; the owner's next Forget wakes it (the wake the parked Forget missed), and it settles
  rmSync(join(fixture.info.dataDir, 'ofr-park'), { force: true });
  const settleStart = Date.now();
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: recallId })).status, 'setup: the owner\'s next Forget').toBe(200);
  await expect.poll(() => owed() + pendingWindows(), { timeout: 120000, interval: 500 }).toBe(0);
  console.log(`OFR-UNPARK settled in ${Date.now() - settleStart} ms, pid ${pid} -> ${fixture.info.pid}`);

  // 4: a fresh room message after the walk settled
  const roomAfter = await roomTurn('Rafter');
  const answeredAfter = await answers();
  const rows = {
    after: { tag: roomAfter.tag, ...carries(roomAfter.request), shown: /HEMLOCK3384|BRACKEN6407/.test(await shownOf()), answered: answeredAfter > answeredBefore + 1 },
    samePid: fixture.info.pid === pid,
  };
  console.log(`OFR-ROOM-UNPARK ${JSON.stringify(rows)}`);
  expect(rows, 'H271 control: the walk settled without a restart; a fresh room message is answered, still without F and W').toEqual({
    after: { tag: 'Rafter', keep: true, gone: false, words: false, room: false, shown: false, answered: true },
    samePid: true,
  });
}, 600000);
