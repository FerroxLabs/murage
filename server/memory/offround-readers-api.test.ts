// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// OFFROUND-B readers (q1026-offround r4). The fix reads a record's own mark with the owner-turn reader ONLY in the owner's own direct turn.
// Through the booted server and a scripted engine that records what each turn is handed, with the owner's Forget committed as roots of a
// seeding bulk revoke (the U2 seed's shape, commitRevoke({ into }): its direct rows and its pending window, revoke-commit.ts:421-424; a single
// Forget writes no window, :304-306) and then the bulk activated at the next start:
//   R  a room of the owner and the bot, G a room shared with an outside person (a linked channel person asks there): a forgotten pin and a
//      pin resting on forgotten words are in no request and on no shown line, during the pending window and after it;
//   D  the owner's own direct turn during the pending window: an untouched pin and a recalled memory are still handed over.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../../scripts/control-murage.ts';
import { raiseLevel } from '../testing/raise-level.ts';
import { writeEpisode } from './pip-episodes.ts';

const KEEP = 'MARIGOLD5120', GONE = 'HEMLOCK3384', WORDS = 'BRACKEN6407', RECALL = 'COBALT8825';
const SURVEY = 'PELICAN7731', BUOYS = 'SALTMARSH4410', INVENTORY = 'CORMORANT5528', CRATES = 'DRIFTWOOD6619';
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
// the pending rows of the fixture's seeding bulk only (the window under test is the bulk's, never a leftover of another revoke)
const bulkWindows = () => readDb(db => Number((db.prepare("SELECT (SELECT count(*) FROM memory_deny_pending p JOIN memory_revoke_jobs j ON j.revoke_id=p.revoke_id WHERE j.state='seeding' AND json_extract(j.root,'$.cause')='ofr-seed')+(SELECT count(*) FROM memory_deny_pending_scope p JOIN memory_revoke_jobs j ON j.revoke_id=p.revoke_id WHERE j.state='seeding' AND json_extract(j.root,'$.cause')='ofr-seed') AS n").get() as { n: number }).n));
const pendingWindows = () => readDb(db => Number((db.prepare('SELECT (SELECT count(*) FROM memory_deny_pending)+(SELECT count(*) FROM memory_deny_pending_scope) AS n').get() as { n: number }).n));

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // the scripted engine: records what it was handed; "SAVE <words>" saves them with the bot's memory tool; "ASK [tag]" only records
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
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'noted',threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'ofr-requests.jsonl'), JSON.stringify({ tag: 'error', error: String(error) }) + '\\n'); }); return;`;
  fixture = await launchVerificationServer({ ...process.env, MURAGE_MEMCORE: '' }, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    // while the park file exists no runner, drain or marker slice advances anything (memsweep-owner-read-pending), and every owner root
    // (not a policy or epoch watermark, not an audience receipt root) is committed into the open 'ofr-seed' bulk, opened by the first; the
    // next start with no park file activates it (activateBulkRevoke, as the U2 drain does), which ends its window
    globalThis.__ofrPark = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'ofr-park'));
    const patch = (url, pairs, prefix = '') => { let source = prefix + fs.readFileSync(new URL(url),'utf8'); for (const [anchor, add] of pairs) { if (source.split(anchor).length !== 2) throw Error('fixture anchor changed: ' + anchor.slice(0, 60)); source = source.replace(anchor, anchor + add); } return {format:'module-typescript',shortCircuit:true,source}; };
    registerHooks({load(url, context, next) {
      if (url.endsWith('/memory/revoke-marker.ts')) return patch(url, [['function detailedSlice(db: DatabaseSync, rows: number, ms: number, late: LateBuild | null, maxChanges: number, opts: MarkerSliceOptions, prune: boolean): MarkerSliceOutcome {', " if(globalThis.__ofrPark())return {outcome:'idle'};"]]);
      if (url.endsWith('/memory/revoke-commit.ts')) return patch(url, [['function commitRevokeIn(tx: DatabaseSync, root: RevokeRoot, options: RevokeOptions): number {',
        " if(globalThis.__ofrPark()&&options.into===undefined&&root.kind!=='policy'&&root.kind!=='epoch'&&root.cause!=='receipt-revoked'&&hasWritetime(tx)){const open=st(tx,\\"SELECT revoke_id AS r FROM memory_revoke_jobs WHERE state='seeding' AND json_extract(root,'$.cause')='ofr-seed'\\").get();options={...options,into:open?Number(open.r):openBulkRevoke(tx,'ofr-seed',false)};}"]],
        "globalThis.__ofrActivate=(db)=>{if(db.isTransaction)return;const open=st(db,\\"SELECT revoke_id AS r FROM memory_revoke_jobs WHERE state='seeding' AND json_extract(root,'$.cause')='ofr-seed'\\").get();if(!open)return;db.exec('BEGIN IMMEDIATE');try{activateBulkRevoke(db,Number(open.r));db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}};\\n");
      if (url.endsWith('/memory/memory-revocation.ts')) return patch(url, [
        ['export function wakeMemoryRevocation(getDb: () => DatabaseSync, next?: RevocationRunnerOptions, resume = next !== undefined): void {', ' if(globalThis.__ofrPark())return; if(next)globalThis.__ofrActivate?.(getDb());'],
        ['export function drainRevokeMarkerBounded(db: DatabaseSync, budget: { rows: number; ms: number } = SEND_FENCE_DRAIN, options: { background?: boolean } = {}): boolean {', ' if(globalThis.__ofrPark())return false;'],
      ]);
      // a room named "OFR guest <tag>" is bound to an outside person (a linked channel person, roomrecall-h131 H4), whose own question
      // starts the member turn (the owner cannot post into an outside person's conversation)
      if (url.endsWith('/server/index.ts')) return patch(url, [['let group = store.createGroup(name, memberIds.filter(id => !stagedMembers.includes(id)), false, section, setup);',
        " if(name.startsWith('OFR guest ')){const tag=name.slice(10);const id=ofrObserve({platform:'telegram',authorityId:'ofr-fixture',userId:group.id,connectionId:'ofr-fixture'});ofrLink(ofrTicket(),{bindingId:id,expectedRevision:1,as:'person'});ofrBind(group.threadId,ofrResolve(id));store.appendMessage(group.threadId,{role:'user',kind:'text',text:'ASK ['+tag+'] Alpha, what do you keep in the loft?',origin:'unproven'});setTimeout(()=>void runGroupMemberTurn(group.id,group.threadId,memberIds[0],0),0);}"]],
        "import {bindHumanThread as ofrBind,observeVerifiedHuman as ofrObserve,linkHumanBinding as ofrLink,resolveHumanBinding as ofrResolve} from './human-principals.ts';import {ownerMemoryTicket as ofrTicket} from './memory/authority.ts';\\n");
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

it('OFFROUND-B readers: a room and an outside person never get a forgotten pin or a pin on forgotten words, during the Forget\'s pending window and after it; the owner\'s own turn keeps its other memory', async () => {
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
  const shownOf = async (threadId: string) => JSON.stringify((await api('GET', `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []);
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
  // R: a memory the owner's own turn recalls by its words (never pinned, never forgotten)
  const savedR = await turn(`/api/bots/${alpha.id}/messages`, { threadId: alpha.threadId, text: `SAVE The lanterns are ${RECALL} blue.` }, 'save');
  expect(savedR.saved, 'setup: the bot saved the recall fact').toMatchObject({ status: 200, result: { state: 'active' } });

  const room = await api('POST', '/api/groups', { name: 'OFR owner room', memberIds: [alpha.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: alpha.id } } });
  expect(room.status, JSON.stringify(room.body)).toBe(201);
  const roomOf = room.body.group as { id: string; threadId: string };
  const roomTurn = (tag: string) => turn(`/api/groups/${roomOf.id}/messages`, { text: `ASK [${tag}] Alpha, what do you keep in the loft?` }, tag);
  const guestTurn = async (tag: string) => {
    const before = records().length, made = await api('POST', '/api/groups', { name: `OFR guest ${tag}`, memberIds: [alpha.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: alpha.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return { row: await awaitRow(before, tag), threadId: String(made.body.group.threadId) };
  };
  // K and F as their pinned fact records, quoted or JSON-escaped (F's own source line is not what was forgotten); W's words anywhere (record, source or checkpoint)
  const carries = (text: string) => ({ keep: new RegExp(`pinned by the owner\\)\\W{0,3}The fixture keeps ${KEEP}`).test(text),
    gone: new RegExp(`; fact[^)]*\\)\\W{0,3}The fixture keeps ${GONE}`).test(text), words: text.includes(WORDS) });
  // the owner's own chat: its memory section only (the chat lines after it carry the owner's own SAVE lines)
  const memoryOf = (row: Record<string, any>) => { try { const text = String(JSON.parse(row.request).text ?? ''), end = text.indexOf('</remembered-context>'); return end < 0 ? '' : text.slice(0, end); } catch { return ''; } };

  // control, before any Forget: the owner's room is handed every pin (so the rows below can fail), the outside person none of them
  const roomBefore = await roomTurn('Rbefore');
  expect({ tag: roomBefore.tag, ...carries(roomBefore.request) }, 'setup: the owner\'s room is handed the three pins').toEqual({ tag: 'Rbefore', keep: true, gone: true, words: true });
  const guestBefore = await guestTurn('Gbefore');
  expect({ tag: guestBefore.row.tag, ...carries(guestBefore.row.request) }, 'setup: the outside person ran and was handed no pin').toEqual({ tag: 'Gbefore', keep: false, gone: false, words: false });

  // a turn with no Forget anywhere: its whole request is logged for the byte compare of base and tip (item 4, compared outside the test)
  const plain = await turn(`/api/bots/${alpha.id}/messages`, { threadId: alpha.threadId, text: `ASK [Dplain] What colour are the lanterns ${RECALL}?` }, 'Dplain');
  console.log(`OFR-NOFORGET ${JSON.stringify(plain)}`);
  // The unpinned episodes use disjoint text and only one shares the exact bytes of the forgotten record.
  type Source = { sourceId: string; revision: number; start: number; end: number };
  const handles = () => readDb(db => db.prepare(
    "SELECT id AS sourceId, revision, 0 AS start, 1 AS end FROM memory_sources WHERE thread_id=? AND speaker='owner' AND state='active' ORDER BY rowid",
  ).all(alpha.threadId) as Source[]);
  await expect.poll(() => handles().length, { timeout: 60000 }).toBeGreaterThanOrEqual(4);
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const scope = db.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=?").get(alpha.id) as { id: string };
    const common = { botId: alpha.id, scopeId: scope.id, threadId: alpha.threadId };
    const forgotten = db.prepare(
      'SELECT source_id AS sourceId, source_revision AS revision, start_byte AS start, end_byte AS end FROM memory_evidence WHERE record_id=?',
    ).all(goneId) as Source[];
    expect(forgotten).toHaveLength(1);
    const safeHandles = handles().filter(row => row.sourceId !== forgotten[0].sourceId && !wordsSources.includes(row.sourceId));
    expect(safeHandles.length).toBeGreaterThanOrEqual(3);
    expect(writeEpisode(db, { ...common, closingMessageId: 'ofr-survey', handles: safeHandles.slice(-3),
      text: `The owner and Alpha planned the ${SURVEY} harbour survey with ${BUOYS} marker buoys.` })).toEqual({ written: true });
    expect(writeEpisode(db, { ...common, closingMessageId: 'ofr-inventory', handles: [forgotten[0], ...safeHandles.slice(-2)],
      text: `Alpha logged the ${INVENTORY} inventory with ${CRATES} crates.` })).toEqual({ written: true });
  } finally { db.close(); }
  await fixture.restart();
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': ((await (await fetch(fixture.info.url + '/api/desktop-secret')).json()) as { secret: string }).secret };
  const surveyChat = await api('POST', `/api/bots/${alpha.id}/tasks`, { title: 'Survey chat' });
  expect(surveyChat.status).toBe(201);
  const episodeTurn = (tag: string, text: string) => turn(`/api/bots/${alpha.id}/messages`,
    { threadId: surveyChat.body.task.threadId, text: `ASK [${tag}] ${text}` }, tag);
  const readEpisode = async (tag: string, query: string, marker: string) => {
    const row = await episodeTurn(tag, `What about ${query}?`);
    return { tag: row.tag, episode: memoryOf(row).includes(marker), forgotten: String(row.request).includes(GONE) };
  };
  expect((await episodeTurn('Eopen', 'Good afternoon.')).tag).toBe('Eopen');
  expect((await api('PATCH', `/api/bots/${alpha.id}`, { continuity: true })).status).toBe(200);
  expect(await readEpisode('Ebefore', SURVEY, BUOYS)).toMatchObject({ tag: 'Ebefore', episode: true });
  expect(await readEpisode('Fbefore', INVENTORY, CRATES)).toMatchObject({ tag: 'Fbefore', episode: true });

  // the owner forgets F (Memory screen) and the line W rests on, both roots of the seeding bulk: its window stays open
  writeFileSync(join(fixture.info.dataDir, 'ofr-park'), '');
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: goneId })).status, 'setup: forget the pin').toBe(200);
  for (const id of wordsSources) expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'source', id })).status, 'setup: forget the words').toBe(200);
  expect(bulkWindows(), 'setup: the Forget left its bulk pending window open').toBeGreaterThan(0);

  const rows: Record<string, { gone: boolean; words: boolean; shown: boolean }> = {};
  const roomPending = await roomTurn('Rpending');
  rows.roomPending = { gone: carries(roomPending.request).gone, words: carries(roomPending.request).words, shown: /HEMLOCK3384|BRACKEN6407/.test(await shownOf(roomOf.threadId)) };
  const guestPending = await guestTurn('Gpending');
  rows.guestPending = { gone: carries(guestPending.row.request).gone, words: carries(guestPending.row.request).words, shown: /HEMLOCK3384|BRACKEN6407/.test(await shownOf(guestPending.threadId)) };
  // the owner's own direct turn in the same window: the untouched pin K and the recalled R are handed over (bundle.ts restsOnWithheld,
  // recall); F and W are not
  const direct = await turn(`/api/bots/${alpha.id}/messages`, { threadId: alpha.threadId, text: `ASK [Dpending] What colour are the lanterns ${RECALL}? And what do you keep in the loft?` }, 'Dpending');
  expect(await readEpisode('Epending', SURVEY, BUOYS), 'the unrelated episode survives while Forget is pending')
    .toEqual({ tag: 'Epending', episode: true, forgotten: false });
  expect(await readEpisode('Fpending', INVENTORY, CRATES), 'the episode on forgotten words stays out while Forget is pending')
    .toEqual({ tag: 'Fpending', episode: false, forgotten: false });
  expect(bulkWindows(), 'the bulk window was open for every pending row').toBeGreaterThan(0);

  // the window ends
  console.log(`OFR-PENDING ${JSON.stringify({ rows, roomPending: roomPending.tag, guestPending: guestPending.row.tag, roomPendingKeep: carries(roomPending.request).keep, direct: { tag: direct.tag, ...carries(memoryOf(direct)), recall: memoryOf(direct).includes(`"The lanterns are ${RECALL} blue."`) } })}`);
  // a restart with no park file activates the bulk (its wakes were held while parked), and nothing parks it again
  rmSync(join(fixture.info.dataDir, 'ofr-park'), { force: true });
  await fixture.restart();
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': ((await (await fetch(fixture.info.url + '/api/desktop-secret')).json()) as { secret: string }).secret };
  await expect.poll(pendingWindows, { timeout: 120000 }).toBe(0);
  expect(await readEpisode('Esettled', SURVEY, BUOYS), 'the unrelated episode survives after Forget settles')
    .toEqual({ tag: 'Esettled', episode: true, forgotten: false });
  expect(await readEpisode('Fsettled', INVENTORY, CRATES), 'the episode on forgotten words stays out after Forget settles')
    .toEqual({ tag: 'Fsettled', episode: false, forgotten: false });

  const roomAfter = await roomTurn('Rafter');
  rows.roomAfter = { gone: carries(roomAfter.request).gone, words: carries(roomAfter.request).words, shown: /HEMLOCK3384|BRACKEN6407/.test(await shownOf(roomOf.threadId)) };
  const guestAfter = await guestTurn('Gafter');
  rows.guestAfter = { gone: carries(guestAfter.row.request).gone, words: carries(guestAfter.row.request).words, shown: /HEMLOCK3384|BRACKEN6407/.test(await shownOf(guestAfter.threadId)) };
  console.log(`OFR-ROWS ${JSON.stringify({ rows, roomPendingKeep: carries(roomPending.request).keep, direct: { tag: direct.tag, ...carries(memoryOf(direct)), recall: memoryOf(direct).includes(`"The lanterns are ${RECALL} blue."`) } })}`);

  // a room and an outside person: the forgotten pin and the pin on forgotten words are in no request and on no shown line, in the window and after
  expect(rows, 'OFFROUND-B readers: no forgotten pin and no pin on forgotten words for a room or an outside person').toEqual({
    roomPending: { gone: false, words: false, shown: false }, guestPending: { gone: false, words: false, shown: false },
    roomAfter: { gone: false, words: false, shown: false }, guestAfter: { gone: false, words: false, shown: false },
  });
  // a room reads its pins with every pending window counted (fail closed, lineage-types.ts LineageReader.settled): while the walk is in
  // flight its turn is not dispatched with a pin the window covers, on base and tip; only the owner's own direct turn reads the settled view
  expect(roomPending.tag, 'OFFROUND-B readers: the room keeps the pending window (not the owner-turn reader)').toBe('not-sent');
  // the owner's own direct turn in the window: K pinned and R recalled are handed over; F and W are not
  expect({ tag: direct.tag, ...carries(memoryOf(direct)), recall: memoryOf(direct).includes(`"The lanterns are ${RECALL} blue."`) }, 'OFFROUND-B owner turn: other memory stays usable in the window')
    .toEqual({ tag: 'Dpending', keep: true, gone: false, words: false, recall: true });
}, 900000);
