// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// TOOLAUDIT-B H2 (q1024-forgettool): release-notes/1.0.24.md:9 "Ask a bot to forget something and it forgets that one item. Everything
// else it knows stays put." Through the shipped doors on a started server: the owner types a line in the bot's own chat, the engine calls
// POST /api/internal/memory/{save,forget,search} with the turn's own memory credential (the order file says which, once per turn), the
// same door the spawned memory proxy posts memory_forget to (drivers/memory-forget-proxy-1024.test.ts drives the proxy itself).
//  F1-OWNER    owner says remember X and Y; owner says forget X: the bot's memory_forget answers forgotten, X is already tombstoned
//              owner-forget when it answers (FORGET-SIMPLE: forgotten inside the call, the turn still running), and a later owner
//              turn's memory_search no longer finds X while Y is still found (one item only).
//  F2-HANDLE   the same through the turn-local handle (mN) the bot was shown for X in <remembered-context>: that one memory is forgotten.
//  F3-ROOM     control: the owner's line in a room never forgets (not the owner's direct chat): refused, X still found.
//  F4-OUTSIDE  control: a turn Murage does not see in full (outside-marked at its start) never forgets: refused, X still found.
//  F5-CLAIM    claims row: the 1.0.24 note still promises it, and the bot is told it can (memorySystemPrompt names memory_forget).
//  F6-SHARED   a memory whose scope the owner granted (Settings > Memory bind) to a room or to another bot is shared: refused, not forgotten.
//  F7-ONE-ITEM a line that holds several memories (a source or checkpoint record) is never forgotten whole: refused, not forgotten.
// FORGET-SIMPLE (q1024-forgetdesign-r3, MAIN-RULING 2026-12-01T05:12:02Z): F8-RETRY, F9-DOWNGRADE, FW4b, FW16, FW18-FW21 and the old FW12
// guarded the owed window (turn_forget_owed, drain, retry, 20 s settle); that window no longer exists, so they are removed. Every store
// assert below is read right after the door's answer, while the asking turn is still running (the order's `wait` step keeps it alive).
// FW27-FW29 (MAIN-RULING 2026-12-01T07:03:42Z): the store commits first, then the notebook; no undo; a failed notebook write is said in
// the answer and the next forget cleans it; a bot edit made while a forget runs survives a forget whose commit fails; FW30 a repeated
// {id} forget after a failed notebook write says so and names the words call that cleans it.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { dataDirLeasePaths } from './data-dir-lease.ts';
import { requireWindowsAddon } from './engine-exclusion.ts';
import { projectUpdateCopyDir, projectUpdateCopyPlaces } from './project-update-copy.ts';
import { memorySystemPrompt } from './workspace.ts';
import { forgottenLineKeys } from './memory/line-keys.ts';

import { openSetAsidePlace, SET_ASIDE_FILE, SET_ASIDE_KEY } from './memory/set-aside.ts';

let fixture: VerificationServer;
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const results = (): Array<{ status: number; result: any }> =>
  existsSync(dataFile('memremove-results.jsonl')) ? readFileSync(dataFile('memremove-results.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
function row<T>(sql: string, ...args: Array<string | number>): T | undefined {
  const db = new DatabaseSync(dataFile('messages.db'), { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(sql).get(...args) as T | undefined; } finally { db.close(); }
}
const stateOf = (id: string, version = 1) => row<{ state: string }>('SELECT state FROM memory_records WHERE id=? AND version=?', id, version)?.state;
const AUTO_REVIEWER = 'approvals_reviewer = "guardian_subagent"';
const forgetStatuses = () => existsSync(dataFile('forget-http.log')) ? readFileSync(dataFile('forget-http.log'), 'utf8').trim().split('\n').map(Number) : [];

async function startServer(version = '0.100.0', coreOn = false) {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  // an ordered turn sends its one memory call and records what the door answered; any other turn answers as before
  const replacement = `{
    const orderFile = removePath.join(process.env.MURAGE_DATA_DIR, 'memremove-order.json');
    if (removeFs.existsSync(orderFile)) {
      const order = JSON.parse(removeFs.readFileSync(orderFile, 'utf8')); removeFs.rmSync(orderFile);
      void (async () => {
        const env = turn.integrations?.memory?.env;
        if (!env) throw Error('fixture memory mount missing');
        // a step list runs in order in this one turn: a memory call, or an engine tool start (a web fetch) Murage judges as it would any other
        for (const step of order.steps ?? [order]) {
          // wait: the turn stays running this long (the asserts after the door's answer read the store while it runs)
          if (step.wait) { await new Promise(resolve => setTimeout(resolve, step.wait)); continue; }
          // say: the engine's reply text, sent while the turn keeps running (FW40: the server stops before the turn ends)
          if (step.say) { emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:step.say,threadId:turn.threadId,turnId}); continue; }
          if (step.topicRead) {
            const report = result => removeFs.appendFileSync(removePath.join(process.env.MURAGE_DATA_DIR, 'memremove-results.jsonl'), JSON.stringify({status:0,result})+'\\n');
            const {spawn} = await import('node:child_process');
            const script = "process.stdout.write('ready');process.stdin.once('data',()=>process.stdout.write(require('node:fs').readFileSync('pond.md')))";
            const child = spawn(process.execPath,['-e',script],{cwd:turn.cwd,env:{},stdio:['pipe','pipe','pipe']});
            const ready = await new Promise((resolve,reject)=>{child.stdout.once('data',chunk=>resolve(String(chunk)));child.once('error',reject);});
            report({ready,chosen:turn.cwd===step.dir});
            let body='';
            child.stdout.on('data',chunk=>{body+=String(chunk);});
            const done=new Promise(resolve=>child.once('close',code=>resolve(code)));
            const until=Date.now()+30000;
            while(!removeFs.existsSync(step.go)&&Date.now()<until)await new Promise(r=>setTimeout(r,25));
            child.stdin.end('go');
            report({code:await done,body});
            continue;
          }
          if (step.frame) {
            removeFs.appendFileSync(removePath.join(process.env.MURAGE_DATA_DIR, 'memremove-results.jsonl'), JSON.stringify({status: 0, result: {frame: String(turn.text ?? ''), sessionReset: turn.sessionReset === true, resumed: Boolean(turn.resumeCursor)}}) + '\\n');
            continue;
          }
          if (step.tool) {
            emit({type:'item.started',itemType:'tool',origin:'engine',itemId:'memremove-tool-'+turnId,title:step.tool,input:step.input,threadId:turn.threadId,turnId});
            emit({type:'item.completed',itemType:'tool',origin:'engine',itemId:'memremove-tool-'+turnId,title:step.tool,ok:step.ok ?? true,...(step.detail ? {detail:step.detail} : {}),threadId:turn.threadId,turnId});
            await new Promise(resolve => setTimeout(resolve, 1500));
            continue;
          }
          // handleFor: name the line of this turn's <remembered-context> frame (it rides in the turn text) that holds these words by its turn-local handle: the one
          // memory line, not the checkpoint or source line quoting the same chat (those hold several memories; F7 shows they are refused)
          if (step.handleFor) {
            const lines = String(turn.text ?? '').split('\\n').filter(line => line.includes(step.handleFor) && /\\bm\\d+\\b/.test(line) && !/; (checkpoint|source)\\)/.test(line));
            step.body = { handle: lines[0]?.match(/\\bm\\d+\\b/)?.[0] ?? 'no-line' };
          }
          const response = await fetch(new URL(step.path, env.MURAGE_HARNESS_URL), {
            method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + removeSecret('MURAGE_MEMORY_TOKEN', env)},
            body: JSON.stringify(step.body)
          });
          removeFs.appendFileSync(removePath.join(process.env.MURAGE_DATA_DIR, 'memremove-results.jsonl'), JSON.stringify({status: response.status, result: await response.json().catch(() => null)}) + '\\n');
        }
      })().catch(error => removeFs.appendFileSync(removePath.join(process.env.MURAGE_DATA_DIR, 'memremove-results.jsonl'), JSON.stringify({status: -1, result: {error: String(error)}}) + '\\n')).finally(() => {
        emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:order.reply ?? 'memory call sent',threadId:turn.threadId,turnId});
        active.delete(turn.threadId);
        emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
      });
      return;
    }
  }
  ${anchor}`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.MURAGE_MEMCORE = ${JSON.stringify(coreOn ? '1' : '')};
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    const wordsFault = path.join(process.env.MURAGE_DATA_DIR, 'p04-words-fault');
    globalThis.p04FailWords = phase => {
      if (!fs.existsSync(wordsFault) || fs.readFileSync(wordsFault, 'utf8') !== phase) return;
      fs.unlinkSync(wordsFault);
      if (phase === 'rollback') throw new Error('fixture: words transaction rollback');
      globalThis.p04WordsCommitted = true;
    };
    // the revoke walk in flight (memsweep-owner-save-pending-1024-api.test.ts): while the park file exists no runner, drain or marker slice advances it
    globalThis.__memremovePark = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-park'));
    // the fake engine stands in for an engine whose tool items Murage sees in full (Claude, Codex: index.ts marks every turn of any other
    // engine outside at its start); while the unseen file exists it is that other engine again (the outside-marked control)
    globalThis.__memremoveUnseen = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-unseen'));
    // the turn read outside mail (the email runtime's email_read marks the turn through markTurnEmailDerived); while the mail file exists every turn is that turn
    globalThis.__memremoveMail = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'memremove-mail'));
    // FW27/FW28: while fw-notebook-fail exists every notebook save fails (a full or failing disk, or a crash before the rename)
    // FW41: while fw-notebook-kill exists the process dies there instead (SIGKILL, the file goes first): after the Forget's commit, before its first notebook save
    globalThis.__fwNotebookFail = () => {
      const kill = path.join(process.env.MURAGE_DATA_DIR, 'fw-notebook-kill');
      if (fs.existsSync(kill)) { fs.rmSync(kill); process.kill(process.pid, 'SIGKILL'); }
      return fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'fw-notebook-fail'));
    };
    globalThis.__copyBusy = () => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'cycle-lock'));
    globalThis.__fwDisk = () => {
      const marker = path.join(process.env.MURAGE_DATA_DIR, 'fw-away');
      if (!fs.existsSync(marker)) return;
      const root = path.join(process.env.MURAGE_DATA_DIR, 'workspaces');
      for (const name of fs.readdirSync(root)) fs.renameSync(path.join(root, name), path.join(process.env.MURAGE_DATA_DIR, 'aside', name));
      if (fs.readFileSync(marker, 'utf8') === 'other') fs.mkdirSync(path.join(root, 'other'));
      fs.writeFileSync(marker + '-entries', JSON.stringify(fs.readdirSync(root)));
      fs.rmSync(marker);
    };
    // FW29: the bot's own engine edits its notebook file while a forget transaction is open (just before its COMMIT): only inside the
    // transaction whose commit the test made fail (fw_child holds its deferred row), once
    globalThis.__fwBotEdit = (db) => {
      const marker = path.join(process.env.MURAGE_DATA_DIR, 'fw-botedit.json');
      if (!fs.existsSync(marker) || !db.prepare("SELECT 1 FROM sqlite_schema WHERE name='fw_child'").get() || !db.prepare('SELECT 1 FROM fw_child LIMIT 1').get()) return;
      const order = JSON.parse(fs.readFileSync(marker, 'utf8')); fs.rmSync(marker); fs.appendFileSync(order.file, order.line);
    };
    const diagnostics = await import('node:diagnostics_channel');
    diagnostics.subscribe('http.server.response.finish', ({request, response}) => {
      if (request.url === '/api/internal/memory/forget') fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'forget-http.log'), response.statusCode + '\\n');
    });
    // an anchor is a string, or a regular expression where a signature may grow (it still has to match exactly once)
    const hits = (source, anchor) => typeof anchor === 'string' ? source.split(anchor).length - 1 : (source.match(new RegExp(anchor.source, anchor.flags + 'g')) ?? []).length;
    const patch = (url, pairs) => { let source = fs.readFileSync(new URL(url),'utf8'); for (const [anchor, add] of pairs) { if (hits(source, anchor) !== 1) throw Error('revoke park fixture anchor changed: ' + String(anchor).slice(0, 60)); source = source.replace(anchor, found => found + add); } return {format:'module-typescript',shortCircuit:true,source}; };
    const clockFile = path.join(process.env.MURAGE_DATA_DIR, 'fixture-uptime');
    const clock = fs.existsSync(clockFile) && JSON.parse(fs.readFileSync(clockFile, 'utf8'));
    if (clock) {
      const os = (await import('node:os')).default;
      os.uptime = () => { if (clock.seconds === null) throw Error('unavailable'); return clock.seconds; };
      (await import('node:module')).syncBuiltinESMExports();
    }
    registerHooks({load(url, context, next) {
      if (clock && url.endsWith('/channels/boot-id.ts')) {
        return {format:'module', shortCircuit:true, source:'export function bootId() { return ' + JSON.stringify(clock.boot) + '; }'};
      }
      if (url.endsWith('/memory/forget-one.ts')) {
        const loaded = patch(url, [['return { already: Number(known.n)', '']]);
        const before = 'const known = db.prepare';
        const after = 'return { already: Number(known.n)';
        if (loaded.source.split(before).length !== 2) throw Error('P04b words rollback anchor changed');
        return {...loaded, source: loaded.source.replace(before, '(globalThis as any).p04FailWords("rollback"); ' + before)
          .replace(after, '(globalThis as any).p04FailWords("commit"); ' + after)};
      }
      if (url.endsWith('/server/tx-scope.ts')) return patch(url, [
        ['export function txScopeEnd(committed: boolean): void {', " if (committed && (globalThis as any).p04WordsCommitted) { (globalThis as any).p04WordsCommitted = false; throw Error('fixture: words COMMIT landed'); }"],
      ]);
      if (url.endsWith('/memory/revoke-marker.ts')) return patch(url, [['function detailedSlice(db: DatabaseSync, rows: number, ms: number, late: LateBuild | null, maxChanges: number, opts: MarkerSliceOptions, prune: boolean): MarkerSliceOutcome {', " if(globalThis.__memremovePark())return {outcome:'idle'};"]]);
      if (url.endsWith('/email/external-marks.ts')) return patch(url, [['export function engineSeenInFull(driverKind: string | undefined): boolean { return ', "(driverKind === 'fakeLateTerminal' && !globalThis.__memremoveUnseen()) || "], ['export function turnEmailDerived(threadId: string): boolean { return ', "globalThis.__memremoveMail() || "]]);
      // every notebook save (the notebook and its topic notes, the bot's own and a Forget's cleaning pass) goes through saveNotebookFile: its
      // first statement fails while fw-notebook-fail exists, whatever its parameters are
      if (url.endsWith('/server/project-update-copy.ts')) return patch(url, [
        ['export function removeProjectUpdateCopy(dir: string = DATA_DIR): void {', " if (globalThis.__copyBusy()) throw Object.assign(Error('busy'), {code:'EBUSY'});"],
      ]);
      if (url.endsWith('/server/workspace.ts')) return patch(url, [
        [/^function saveNotebookFile\\(.*\\{$/m, " if(globalThis.__fwNotebookFail())throw Object.assign(new Error('injected notebook write failure'),{code:'EIO'});"],
        [/^export function forgetNotebookLines\\(.*\\{$/m, " globalThis.__fwDisk();"],
      ]);
      if (url.endsWith('/server/database.ts')) return patch(url, [['const result = operation(db);', ' if(!nested)globalThis.__fwBotEdit(db);']]);
      if (url.endsWith('/memory/memory-revocation.ts')) return patch(url, [
        ['export function startRevocationJob(db: DatabaseSync, job: RevocationJob, inline: { rows: number; ms: number }): boolean {', ' if(globalThis.__memremovePark())inline={rows:1,ms:0};'],
        ['export function wakeMemoryRevocation(getDb: () => DatabaseSync, next?: RevocationRunnerOptions, resume = next !== undefined): void {', ' if(globalThis.__memremovePark())return;'],
        ['export function drainRevokeMarkerBounded(db: DatabaseSync, budget: { rows: number; ms: number } = SEND_FENCE_DRAIN, options: { background?: boolean } = {}): boolean {', ' if(globalThis.__memremovePark())return false;'],
      ]);
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as removeFs from 'node:fs'; import * as removePath from 'node:path'; import {turnSecret as removeSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    const cli = ${JSON.stringify(fileURLToPath(new URL('./testing/fake-codex-app-server.ts', import.meta.url)))};
    fs.chmodSync(cli, 0o755);
    const codexHome = path.join(process.env.MURAGE_DATA_DIR, 'forget-codex-home');
    fs.mkdirSync(codexHome, {recursive:true});
    fs.writeFileSync(path.join(codexHome, 'auth.json'), '{}');
    // H126: the owner's Codex config hands on-request calls to automatic review; each bot's scoped home is a copy of it
    fs.writeFileSync(path.join(codexHome, 'config.toml'), ${JSON.stringify(AUTO_REVIEWER + '\n')});
    cfg.instances.forgetcodex = {driver:'codex',config:{cli,fullAuto:${version === '0.100.0'}},
      environment:{CODEX_HOME:codexHome,FAKE_CODEX_VERSION:${JSON.stringify('codex-cli ' + version)},FAKE_CODEX_FORGET_ORDER:path.join(process.env.MURAGE_DATA_DIR,'codex-forget-order.json')}};
    cfg.instances.memremove = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    // FW33: the same engine, reporting its native session as an engine that keeps one does (the next turn resumes it unless Murage resets)
    cfg.instances.memsession = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_PLAIN_SESSION:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
}

beforeAll(() => startServer(), 120000);

afterAll(async () => {
  // FORGETTOOL_DUMP=<dir>: keep the door answers and the server log of this run for the receipt
  const dump = process.env.FORGETTOOL_DUMP;
  if (dump && fixture) { const fs = await import('node:fs'); fs.mkdirSync(dump, { recursive: true }); for (const name of fs.readdirSync(fixture.info.dataDir)) if (/\.(jsonl|log)$/.test(name)) fs.copyFileSync(dataFile(name), join(dump, name)); }
  await fixture?.close();
});

type Bot = { id: string; threadId: string };
async function bot(name: string, level?: Record<string, unknown>, instanceId = 'memremove'): Promise<Bot> {
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId, model: 'late-1' } });
  expect(created.status).toBe(201);
  if (level) expect((await raiseLevel(api, created.body.bot.id, level)).status).toBe(200);
  return created.body.bot;
}
/** The owner types `line` in the bot's own chat; that turn's engine sends the one ordered memory call. */
async function ordered(b: Bot, line: string, path: string, body: Record<string, unknown>, settle: 'strict' | 'soft' = 'strict') {
  const before = results().length;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ path, body }));
  expect((await api('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: line })).status).toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  // a forget turn the door refused may never settle on a build without memory_forget: its own assertion, not this wait, says so
  const idle = expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === b.id)?.busy === true, { timeout: 30000 }).toBe(false);
  if (settle === 'strict') await idle; else await idle.catch(() => undefined);
  return results()[before];
}
const save = (b: Bot, line: string, text: string, key: string) =>
  ordered(b, line, '/api/internal/memory/save', { text, evidence: [{ quote: line }], idempotencyKey: key });

const searchIds = async (b: Bot, line: string, query: string) => {
  const found = await ordered(b, line, '/api/internal/memory/search', { query });
  expect(found.status, 'the search door answered').toBe(200);
  return (found.result?.hits ?? []).map((hit: any) => hit.id) as string[];
};
const tombstoned = (id: string) => row<{ ok: number }>("SELECT 1 AS ok FROM memory_tombstones WHERE target_type='record' AND target_id=? AND reason='owner-forget' LIMIT 1", id)?.ok === 1;
const idleBot = async (b: Bot) => expect.poll(async () => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === b.id)?.busy === true, { timeout: 30000 }).toBe(false);
const busy = async (b: Bot) => (await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === b.id)?.busy === true;
/** FORGET-SIMPLE: the owner types `line`; the turn's engine calls memory_forget (`step`: a body or a handleFor), then runs `more` and keeps
 *  running 8 s. Returns the door's answer the moment it lands, with the turn still running: every assert after it reads the store then. */
async function forgetNow(b: Bot, line: string, step: Record<string, unknown>, more: Array<Record<string, unknown>> = [], reply?: string) {
  const before = results().length;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ steps: [{ path: '/api/internal/memory/forget', ...step }, ...more, { wait: 8000 }], ...reply ? { reply } : {} }));
  expect((await api('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: line })).status).toBe(202);
  await expect.poll(() => results().length, { timeout: 60000, interval: 25 }).toBeGreaterThan(before);
  return results()[before]!;
}

it('F1b the tool reports the state of a saved record', async () => {
  const b = await bot('Record fixture', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My kite is orange.', 'My kite is orange.', 'kite-record');
  expect(x.result.state).toBe('active');
  const target = { id: x.result.candidateId, version: 1 };
  const park = dataFile('memremove-park');
  writeFileSync(park, '');
  try {
    for (const line of ['Forget my kite.', 'Forget my kite again.']) {
      const reply = await ordered(b, line, '/api/internal/memory/forget', target);
      expect(reply.status).toBe(200);
      expect(tombstoned(target.id)).toBe(true);
      expect(row("SELECT 1 AS owed FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='memory-revocation' AND state IN ('granted','revoked') LIMIT 1")).toMatchObject({ owed: 1 });
      expect(reply.result).toMatchObject({ forgotten: false, stored: true, done: false, pending: ['engine-sessions', 'derived-cleanup'] });
    }
  } finally { rmSync(park, { force: true }); }
}, 120000);

it('F1-OWNER the owner asks the bot to forget one memory: that one is forgotten, the other stays', async () => {
  const b = await bot('Forgettool owner', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My locker code is 4417.', 'My locker code is 4417.', 'f1-x');
  const y = await save(b, 'My bike is a green Brompton.', 'My bike is a green Brompton.', 'f1-y');
  expect([x.result?.state, y.result?.state], 'setup: both owner lines are active memories').toEqual(['active', 'active']);
  expect(await searchIds(b, 'What is my locker code?', 'locker code'), 'setup: X is recalled before the forget').toContain(x.result.candidateId);
  const forgot = await forgetNow(b, 'Please forget my locker code.', { body: { id: x.result.candidateId, version: 1 } });
  // read right after the door's answer, the asking turn still running: X is already excluded (FORGET-SIMPLE S1)
  expect({ status: forgot.status, forgotten: forgot.result?.forgotten, stored: forgot.result?.stored, done: forgot.result?.done, error: forgot.result?.error, tombstoned: tombstoned(x.result.candidateId) }, 'F1-OWNER memory_forget, excluded when it answers').toEqual({ status: 200, forgotten: false, stored: true, done: false, error: undefined, tombstoned: true });
  expect(await busy(b), 'F1-OWNER the asking turn was still running at that read').toBe(true);
  await idleBot(b);
  expect(await searchIds(b, 'Do you remember my locker code?', 'locker code'), 'F1-OWNER X is no longer recalled').not.toContain(x.result.candidateId);
  expect(await searchIds(b, 'What bike do I ride?', 'green Brompton'), 'F1-OWNER Y stays').toContain(y.result.candidateId);
  expect(tombstoned(y.result.candidateId), 'F1-OWNER Y is not forgotten').toBe(false);
}, 300000);

// MAIN :32233 keeps the tool off when the core is off. Exercise the supported note-id call with the core on.
// A fresh server per version and store mode isolates the executable cache and outside-content history.
describe.each(['0.100.0', '0.117.0', '0.147.0'].flatMap(version =>
  ([true, false] as const).map(coreOn => ({ version, coreOn }))))('legacy $version core=$coreOn', ({ version, coreOn }) => {
  beforeAll(async () => {
    const previous = fixture;
    await startServer(version, coreOn);
    return async () => {
      const current = fixture;
      fixture = previous;
      await current.close();
    };
  }, 120_000);

  it.each(coreOn ? ['Full access', 'No limits'] : ['Ask', 'Full access', 'No limits', 'downgrade'])(
    'H126: %s Forget follows current owner authority', level => checkLegacyForget(version, level, coreOn), 120_000);
});

async function checkLegacyForget(version: string, level: string, coreOn: boolean) {
  const b = await bot('Legacy Codex memory', { fullAccess: true, acknowledgeFullAccess: true });
  const fact = `The practice notebook uses ${level.toLowerCase()} dividers.`;
  const coreBytes = () => ['memcore.db', 'memcore.db-wal'].map(dataFile)
    .some(file => existsSync(file) && readFileSync(file).includes(fact));
  const keptLine = 'Keep the paper clips.';
  let args: { noteIds: string[] } | { id: string; version: number };
  if (coreOn) {
    const stored = await api('POST', '/api/memory/action', { action: 'remember', actionId: `legacy-codex-${b.id}`, text: fact });
    expect(stored.status, JSON.stringify(stored.body)).toBe(200);
    expect(stored.body.note?.noteId).toEqual(expect.any(String));
    expect(coreBytes(), 'the saved note is present in the store before Forget').toBe(true);
    await setNotebook(b, `${fact}\n${keptLine}\n`);
    args = { noteIds: [stored.body.note.noteId] };
  } else {
    const stored = await save(b, fact, fact, 'legacy-codex-fixture');
    expect(stored.result?.state).toBe('active');
    args = { id: stored.result.candidateId, version: 1 };
  }
  const notebook = coreOn ? notebookFile(fact) : null;
  const codex = (await api('GET', '/api/instances')).body.instances.find((instance: any) => instance.instanceId === 'forgetcodex');
  expect(codex?.snapshot.state).toBe('available');
  expect(codex.snapshot.version).toBe('codex-cli ' + version);
  expect((await api('PATCH', `/api/bots/${b.id}`, {
    modelSelection: { instanceId: 'forgetcodex', model: codex.models.default },
    computer: 'off', browser: false, composio: false,
  })).status).toBe(200);
  const permissions = `/api/bots/${b.id}/tasks/${b.threadId}`;
  const ask = async () => {
    const lowered = await api('PATCH', `/api/bots/${b.id}`, { autoApprove: false, fullAccess: false, noLimits: false });
    expect(lowered.status, JSON.stringify(lowered.body)).toBe(200);
    expect((await api('GET', permissions)).body.task.autoApprove).toBe(false);
  };
  if (level === 'Ask') await ask();
  if (level === 'No limits') {
    expect((await raiseLevel(api, b.id, { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  }
  const listed = dataFile(`codex-listed-${b.id}.json`);
  const result = dataFile(`codex-result-${b.id}.json`);
  const release = level === 'downgrade' ? dataFile(`codex-release-${b.id}`) : undefined;
  writeFileSync(dataFile('codex-forget-order.json'), JSON.stringify({
    args, listed, result, release, reviewer: AUTO_REVIEWER, forgetNoteInPrompt: coreOn ? fact : undefined,
  }));
  const routeMark = forgetStatuses().length;
  expect((await api('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: 'Forget the note about my practice notebook.' })).status).toBe(202);
  await expect.poll(() => existsSync(listed) || existsSync(result), { timeout: 60_000 }).toBe(true);
  if (!existsSync(listed)) throw new Error(readFileSync(result, 'utf8'));
  const tools: string[] = JSON.parse(readFileSync(listed, 'utf8'));
  if (release) {
    await ask();
    writeFileSync(release, '');
  }
  if (coreOn) {
    await expect.poll(() => forgetStatuses().length > routeMark || existsSync(result), { timeout: 60_000 }).toBe(true);
    expect(forgetStatuses().slice(routeMark), 'the committed Forget acknowledges over HTTP').toEqual([200]);
  }
  await expect.poll(() => existsSync(result), { timeout: 60_000 }).toBe(true);
  const reply = JSON.parse(readFileSync(result, 'utf8'));
  expect(reply.fixtureError).toBeUndefined();
  expect(tools.filter(tool => tool !== 'memory_forget')).toEqual([
    'memory_search', 'memory_get', 'memory_save', 'memory_propose_correction', 'thread_search', 'thread_list', 'thread_read',
  ]);
  if (coreOn) expect(tools).toContain('memory_forget');
  else {
    // MAIN-RULING FORGETOFFER (board :32233): with MURAGE_MEMCORE off (this server) memory_forget is offered at NO level, as 1.0.25
    // (drivers/memory-proxy.ts:52 forgetOffered, :162 the list); a call to it anyway answers Unknown memory tool (:212) and never reaches the
    // door, so the Ask, Full access, No limits and downgrade rows all hold H126 (never unasked while the core is off) the same way
    expect(tools, `H126 ${level}: memory_forget is not offered with the core off`).not.toContain('memory_forget');
    expect(reply.error, `H126 ${level}: the call is refused by the mount`).toBe('Unknown memory tool');
  }
  if (coreOn) {
    expect(reply.isError ?? false).toBe(false);
    expect(JSON.parse(reply.content[0].text)).toMatchObject({ notes: 1, entries: 1, refused: 0, stored: true });
    expect(JSON.stringify(reply)).not.toContain(fact);
  }
  await idleBot(b);
  const messages = (await api('GET', `/api/threads/${b.threadId}/messages?limit=20`)).body.messages;
  expect(messages).toContainEqual(expect.objectContaining({
    text: coreOn ? 'Fixture turn completed. The saved note was removed.' : 'Fixture turn completed.',
  }));
  expect(forgetStatuses().slice(routeMark)).toEqual(coreOn ? [200] : []);
  if ('id' in args) expect({ tombstoned: tombstoned(args.id), state: stateOf(args.id) }).toEqual({ tombstoned: false, state: 'active' });
  else {
    expect(coreBytes(), 'the forgotten words are absent from the store and its WAL').toBe(false);
    expect(JSON.stringify(messages)).not.toContain(fact);
  }
  if (notebook) expect(readFileSync(notebook, 'utf8').trim()).toBe(keptLine);
}

it('F2-HANDLE the bot forgets the line it was shown by its turn-local handle', async () => {
  const b = await bot('Forgettool handle', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My dentist is Dr Okafor.', 'My dentist is Dr Okafor.', 'f2-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  // the next owner turn is framed with the remembered line as m1 (MEMJSON2) and names it by that handle
  const forgot = await forgetNow(b, 'Forget who my dentist is.', { handleFor: 'Dr Okafor' });
  // the handle the frame gave the dentist line, resolved through this turn's frame: that one memory is forgotten, when the door answers
  expect({ status: forgot.status, forgotten: forgot.result?.forgotten, stored: forgot.result?.stored, done: forgot.result?.done, handle: /^m\d+$/.test(String(forgot.result?.handle)), id: forgot.result?.record?.id, tombstoned: tombstoned(x.result.candidateId) }, 'F2-HANDLE memory_forget by handle').toEqual({ status: 200, forgotten: false, stored: true, done: false, handle: true, id: x.result.candidateId, tombstoned: true });
  await idleBot(b);
}, 300000);

it('F3-ROOM control: the owner\'s line in a room never forgets a memory', async () => {
  const b = await bot('Forgettool room', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My gym is on Rua Augusta.', 'My gym is on Rua Augusta.', 'f3-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  const room = (await api('POST', '/api/groups', { name: 'Forgettool room', memberIds: [b.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: b.id } } })).body.group as { id: string };
  const before = results().length;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ path: '/api/internal/memory/forget', body: { id: x.result.candidateId, version: 1 } }));
  expect((await api('POST', `/api/groups/${room.id}/messages`, { text: 'Forget where my gym is.' })).status, 'setup: the room takes the line').toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  await expect.poll(async () => { const state = (await api('GET', '/api/bots?messages=0')).body.groups.find((group: any) => group.id === room.id); return Boolean(state?.working || state?.busyBotId); }, { timeout: 30000 }).toBe(false);
  const refused = results()[before]!;
  expect({ status: refused.status, code: String(refused.result?.error ?? '').split(':')[0] }, 'F3-ROOM refused').toEqual({ status: 403, code: 'MEMORY_FORGET_OWNER_ONLY' });
  expect(tombstoned(x.result.candidateId), 'F3-ROOM nothing forgotten').toBe(false);
  expect(await searchIds(b, 'Where is my gym?', 'gym Rua Augusta'), 'F3-ROOM X still recalled').toContain(x.result.candidateId);
}, 300000);

// P04b (MAIN-RULING :41623 (3)): the owner's own turn asking the bot to forget is an owner Forget, so the 1.0.26 project update's copy
// (<data>/backups/projects-before-1.0.26, made by the start-up update: server/project-update-1026-api.test.ts W-P04B-COPY) goes first
// (memory/routes.ts after the owner and outside gates); a forget refused at those gates (the owner's line in a room) never removes it.
it('W-P04B-TOOLFORGET the owner\'s own forget turn removes the project update copy; a refused room forget leaves it', async () => {
  const copy = join(dataDirLeasePaths(fixture.info.dataDir).canonicalDataDir, 'backups', 'projects-before-1.0.26');
  mkdirSync(copy, { recursive: true, mode: 0o700 });
  writeFileSync(join(copy, 'project-updates.json'), '{}\n');
  const b = await bot('Forgettool copy', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My boat is the Wrenhollow.', 'My boat is the Wrenhollow.', 'p04b-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  const room = (await api('POST', '/api/groups', { name: 'Forgettool copy room', memberIds: [b.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: b.id } } })).body.group as { id: string };
  const before = results().length;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ path: '/api/internal/memory/forget', body: { id: x.result.candidateId, version: 1 } }));
  expect((await api('POST', `/api/groups/${room.id}/messages`, { text: 'Forget my boat.' })).status, 'setup: the room takes the line').toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  await expect.poll(async () => { const state = (await api('GET', '/api/bots?messages=0')).body.groups.find((group: any) => group.id === room.id); return Boolean(state?.working || state?.busyBotId); }, { timeout: 30000 }).toBe(false);
  const refused = results()[before]!;
  expect(existsSync(join(copy, 'project-updates.json')) && readFileSync(join(copy, 'project-updates.json'), 'utf8'), 'W-P04B-TOOL403 keeps the copy bytes').toBe('{}\n');
  expect({ status: refused.status, code: String(refused.result?.error ?? '').split(':')[0], copy: existsSync(join(copy, 'project-updates.json')) }, 'W-P04B-TOOLFORGET a refused room forget keeps the copy').toEqual({ status: 403, code: 'MEMORY_FORGET_OWNER_ONLY', copy: true });
  const forgot = await forgetNow(b, 'Please forget my boat.', { body: { id: x.result.candidateId, version: 1 } });
  expect({ status: forgot.status, forgotten: forgot.result?.forgotten, stored: forgot.result?.stored, done: forgot.result?.done, error: forgot.result?.error, tombstoned: tombstoned(x.result.candidateId), copy: existsSync(copy), aside: existsSync(`${copy}.removing`) },
    'W-P04B-TOOLFORGET the owner\'s forget removes the copy and records the removal').toEqual({ status: 200, forgotten: false, stored: true, done: false, error: undefined, tombstoned: true, copy: false, aside: false });
  await idleBot(b);
  // The blocked copy must stay whole and the reply must name it.
  const y = await save(b, 'My kayak is the Thornbeck.', 'My kayak is the Thornbeck.', 'p04b-y');
  mkdirSync(copy, { recursive: true, mode: 0o700 });
  writeFileSync(join(copy, 'project-updates.json'), '{}\n');
  const backups = join(fixture.info.dataDir, 'backups');
  const addon = process.platform === 'win32' ? requireWindowsAddon() : undefined;
  const lock = addon?.openFile!(join(copy, 'project-updates.json'), 0);
  let held;
  try {
    if (addon) expect(lock).toBeTruthy();
    else chmodSync(backups, 0o555);
    expect(() => renameSync(copy, `${copy}.removing`), 'the copy cannot move').toThrow();
    held = await forgetNow(b, 'Please forget my kayak.', { body: { id: y.result.candidateId, version: 1 } });
  } finally {
    if (lock) addon!.handleClose!(lock);
    if (!addon) chmodSync(backups, 0o755);
  }
  expect(held.result).toMatchObject({ forgotten: false, finished: false, note: expect.stringMatching(/^Not finished/) });
  expect(readFileSync(join(copy, 'project-updates.json'), 'utf8')).toBe('{}\n');
  expect({ status: held.status, tombstoned: tombstoned(y.result.candidateId), pending: (held.result?.pending ?? []).includes('rescue-copy'), places: (held.result?.rescueCopies ?? []).map((entry: { place: string }) => entry.place).filter((place: string) => place.includes('projects-before-1.0.26')), copy: existsSync(join(copy, 'project-updates.json')) },
    'W-P04B-TOOLFORGET a copy that cannot go makes the owner\'s forget Not finished: rescue-copy naming it').toEqual({ status: 200, tombstoned: true, pending: true, places: [copy], copy: true });
  await idleBot(b);
  // the later cases start with no copy: removed here, and the next forget's answer clears the rescue-copy debt (forget-one.ts reportForget)
  rmSync(copy, { recursive: true, force: true });
}, 300000);

it('F4-OUTSIDE control: a turn marked outside at its start never forgets a memory', async () => {
  const b = await bot('Forgettool outside', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My cat is called Miso.', 'My cat is called Miso.', 'f4-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  writeFileSync(dataFile('memremove-unseen'), '1');
  let refused;
  try { refused = await ordered(b, 'Forget my cat\'s name.', '/api/internal/memory/forget', { id: x.result.candidateId, version: 1 }, 'soft'); }
  finally { (await import('node:fs')).rmSync(dataFile('memremove-unseen'), { force: true }); }
  expect({ status: refused.status, code: String(refused.result?.error ?? '').split(':')[0] }, 'F4-OUTSIDE refused').toEqual({ status: 403, code: 'MEMORY_FORGET_OUTSIDE_TURN' });
  expect(tombstoned(x.result.candidateId), 'F4-OUTSIDE nothing forgotten').toBe(false);
}, 300000);

it('F5-CLAIM claims row: the 1.0.24 note promises the forget, and the bot is told it can forget one memory', () => {
  const note = readFileSync(new URL('../release-notes/1.0.24.md', import.meta.url), 'utf8');
  expect(note).toContain('Ask a bot to forget something and it forgets that one item. Everything else it knows stays put.');
  const prompt = memorySystemPrompt('forgettool-claim');
  // MAIN-RULING FORGETOFFER (board :32233): with the core off memory_forget is not offered, so the bot is pointed to Settings > Memory and
  // never told to call it; with the core on it is told the words forget, as before
  expect(prompt, 'F5-CLAIM core off: points to Settings').toContain('When the owner asks you to forget something, say nothing was forgotten and point to Settings > Memory');
  expect(prompt, 'F5-CLAIM core off: memory_forget never named').not.toContain('memory_forget');
  vi.stubEnv('MURAGE_MEMCORE', '1');
  try {
    const core = memorySystemPrompt('forgettool-claim');
    expect(core, 'F5-CLAIM core on: told it can').toContain('call memory_forget with words: the name, number or phrase itself as it was said');
    expect(core, 'F5-CLAIM told the truth about timing: forgotten at once').toContain('It is forgotten at once from every saved line and memory of yours and from this file.');
    expect(core, 'F5-CLAIM never re-runs an earlier request').toContain('never call memory_forget for an earlier message');
  } finally { vi.unstubAllEnvs(); }
  expect(prompt, 'F5-CLAIM never told it cannot').not.toContain('you cannot forget them');
});


it.each([
  { audience: 'room' as const },
  { audience: 'bot' as const },
])('F6-SHARED a memory whose scope is granted to another $audience is never forgotten', async ({ audience }) => {
  const b = await bot(`Forgettool shared ${audience}`, { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My office door code is 2291.', 'My office door code is 2291.', `f6-${audience}`);
  expect(x.result?.state, 'setup: active').toBe('active');
  const scopeId = row<{ scope_id: string }>('SELECT scope_id FROM memory_records WHERE id=? AND version=1', x.result.candidateId)!.scope_id;
  const subjectId = audience === 'room'
    ? (await api('POST', '/api/groups', { name: 'Forgettool shared room', memberIds: [b.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: b.id } } })).body.group.id
    : (await bot('Forgettool other bot')).id;
  // the owner shares it in Settings > Memory (the shipped bind action)
  expect((await api('POST', '/api/memory/action', { action: 'bind', scopeId, subjectType: audience, subjectId })).status, 'setup: the owner shares the scope').toBe(200);
  const refused = await ordered(b, 'Please forget my office door code.', '/api/internal/memory/forget', { id: x.result.candidateId, version: 1 }, 'soft');
  expect({ status: refused.status, code: String(refused.result?.error ?? '').split(':')[0] }, `F6-SHARED ${audience} refused`).toEqual({ status: 403, code: 'MEMORY_FORGET_SHARED' });
  await idleBot(b);
  expect({ tombstoned: tombstoned(x.result.candidateId), state: stateOf(x.result.candidateId) }, `F6-SHARED ${audience} nothing forgotten`).toEqual({ tombstoned: false, state: 'active' });
}, 300000);

it('F7-ONE-ITEM a line holding several memories (a source or checkpoint record) is never forgotten whole', async () => {
  const b = await bot('Forgettool one item', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My sister lives in Porto.', 'My sister lives in Porto.', 'f7-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  // the owner's chat is kept as source lines (memory/jobs.ts): one row holds the whole chunk of that chat
  await expect.poll(() => row<{ id: string }>("SELECT r.id FROM memory_records r WHERE r.kind IN ('source','checkpoint') AND r.state='active' LIMIT 1")?.id, { timeout: 60000, message: 'setup: a source line exists' }).toBeTruthy();
  const many = row<{ id: string; version: number }>("SELECT r.id AS id, r.version AS version FROM memory_records r WHERE r.kind IN ('source','checkpoint') AND r.state='active' ORDER BY r.created_at DESC LIMIT 1")!;
  const refused = await ordered(b, 'Forget that whole conversation line.', '/api/internal/memory/forget', { id: many.id, version: many.version }, 'soft');
  expect({ status: refused.status, code: String(refused.result?.error ?? '').split(':')[0] }, 'F7-ONE-ITEM refused').toEqual({ status: 409, code: 'MEMORY_FORGET_ONE_ITEM' });
  // FW15 (FABLE-DESIGN q1024-forgettool B1) as MAIN-RULING FORGETOFFER (board :32233) words it with the core off, where a words forget answers
  // MEMORY_FORGET_WORDS_NEEDS_CORE: the refusal points the owner to Settings > Memory and never to a words call
  expect({ settings: String(refused.result?.error ?? '').includes('Tell the owner they can choose Forget in Settings > Memory.'), words: /memory_forget with words/.test(String(refused.result?.error ?? '')) },
    'FW15 the one-item refusal points to Settings, never to words').toEqual({ settings: true, words: false });
  await idleBot(b);
  expect({ tombstoned: tombstoned(many.id) }, 'F7-ONE-ITEM nothing forgotten').toEqual({ tombstoned: false });
}, 300000);

// ---- FABLE-DESIGN q1024-forgettool (q1024-forgetdesign-r2/DESIGN.md, MAIN-RULING 2026-12-01T00:44:54Z): forget by words.
// On a real engine "remember X" goes to the bot's own notebook; the store holds X only in message lines and the checkpoints quoting them.
// The bot calls memory_forget({words}); at the turn's end every line and saved memory of its own scopes holding the words is forgotten by
// the owner's own Forget (memory/forget-words.ts), so a later turn has nothing holding X to read, and Y stays.
// F9 restarts the server, which mints a new desktop proof: ask the running server for it before each FW witness
beforeEach(async () => {
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
});
const holding = (word: string, states = "'active','candidate','superseded','archived','deleted'") =>
  row<{ n: number }>(`SELECT count(*) AS n FROM memory_records WHERE state IN (${states}) AND text LIKE ?`, `%${word}%`)?.n ?? 0;
const lineStates = (word: string) => (() => {
  const db = new DatabaseSync(dataFile('messages.db'), { readOnly: true });
  try { db.exec('PRAGMA busy_timeout=5000'); return (db.prepare("SELECT s.state AS state FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.id LIKE 'message:%' AND json_extract(v.payload,'$.text') LIKE ? ORDER BY s.id").all(`%${word}%`) as { state: string }[]).map(r => r.state); }
  finally { db.close(); }
})();
/** The owner says a line in the chat (its turn runs a harmless search), and waits until the line is captured into memory. */
async function say(b: Bot, line: string, word: string) {
  await ordered(b, line, '/api/internal/memory/search', { query: 'nothing to find here' });
  await expect.poll(() => lineStates(word).includes('active'), { timeout: 60000, message: `setup: the line holding ${word} is captured` }).toBe(true);
}
async function newChat(b: Bot): Promise<Bot> {
  const fresh = await api('POST', `/api/bots/${b.id}/tasks`, { title: 'Quick question' });
  expect(fresh.status, 'setup: a new chat').toBe(201);
  return { id: b.id, threadId: fresh.body.task.threadId };
}
const searchText = async (b: Bot, line: string, query: string) => {
  const found = await ordered(b, line, '/api/internal/memory/search', { query });
  expect(found.status, 'the search door answered').toBe(200);
  return JSON.stringify(found.result?.hits ?? []);
};

const forgetWordsNow = (b: Bot, line: string, words: string[], more: Array<Record<string, unknown>> = [], reply?: string) => forgetNow(b, line, { body: { words } }, more, reply);
const tableExists = (name: string) => row<{ ok: number }>("SELECT 1 AS ok FROM sqlite_schema WHERE name=?", name)?.ok === 1;
// MAIN-RULING FORGETOFFER (board :32233): this server runs with MURAGE_MEMCORE off, where memory_forget is not offered (drivers/memory-proxy.ts
// :52, :162) and a words forget that reaches the door anyway is refused before it reads or touches anything: 409
// MEMORY_FORGET_WORDS_NEEDS_CORE (memory/forget-one.ts:216, reached from memory/routes.ts:251-253). Each FW case below that drives {words}
// pins that refusal and that every row, line and notebook it names is still there; the 1.0.24 words behaviour these cases first guarded
// belongs to the core-on build (carried with R1, MAIN-RULING q1026-forgetrest board :35133).
const refusal = (answer: { status: number; result: any }) => ({ status: answer.status, code: String(answer.result?.error ?? '').split(':')[0] });
const NEEDS_CORE = { status: 409, code: 'MEMORY_FORGET_WORDS_NEEDS_CORE' };
const wordsAnchors = () => row<{ n: number }>("SELECT count(*) AS n FROM memory_records WHERE id LIKE 'forget-words:%'")?.n ?? 0;

it('FW1 words forget, X alone in its lines (dentist shape): when the door answers every line holding X is ended, Y stays; FW3 a new chat at once has no X', async () => {
  const b = await bot('Forgettool words dentist', { fullAccess: true, acknowledgeFullAccess: true });
  await say(b, 'Please remember this about me: my dentist is Dr Okafor.', 'Okafor');
  await say(b, 'Please also remember: my bike is a green Brompton.', 'Brompton');
  const readable = holding('Okafor', "'active','candidate'");
  expect(readable, 'setup: X is held by active rows before the forget').toBeGreaterThan(0);
  const forgot = await forgetWordsNow(b, 'Please forget who my dentist is.', ['Okafor']);
  // read right after the door's answer, the asking turn still running: refused (FORGETOFFER :32233), nothing holding X was ended
  // (a checkpoint the asking turn rolls may quote X once more, so the readable rows are counted as never fewer, not as equal)
  expect({ ...refusal(forgot), lost: holding('Okafor', "'active','candidate'") < readable, linesEnded: lineStates('Okafor').some(state => state === 'deleted'), anchors: wordsAnchors(), owedTable: tableExists('turn_forget_owed') },
    'FW1 refused with the core off, nothing forgotten').toEqual({ ...NEEDS_CORE, lost: false, linesEnded: false, anchors: 0, owedTable: false });
  expect(lineStates('Brompton'), 'FW1 Y lines stay').toContain('active');
  expect(await busy(b), 'FW1 the asking turn was still running at that read').toBe(true);
  await idleBot(b);
  // FW3: a new chat; Y is found, and X is still held exactly as before (the refusal took nothing)
  const fresh = await newChat(b);
  expect(await searchText(fresh, 'What bike do I ride?', 'green Brompton bike'), 'FW3 Y is found').toContain('Brompton');
  expect(holding('Okafor', "'active','candidate'"), 'FW3 X is still held after the refused forget').toBeGreaterThanOrEqual(readable);
}, 300000);

/** The turn-start frame of the next owner turn in `b`'s chat, with what the engine was told about its session. */
async function nextTurn(b: Bot, line: string): Promise<{ frame: string; sessionReset: boolean; resumed: boolean }> {
  const before = results().length;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ steps: [{ frame: true }] }));
  expect((await api('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: line })).status).toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  await idleBot(b);
  return results()[before]?.result;
}
it('FW4a same chat, the owner\'s next message right after the forget turn: the replay holds no X, has Y, and the session is not resumed', async () => {
  const b = await bot('Forgettool words same chat', { fullAccess: true, acknowledgeFullAccess: true });
  const y = await ordered(b, 'My gym locker code is 6290. My scooter is a red Vespa.', '/api/internal/memory/save', { text: 'My scooter is a red Vespa.', evidence: [{ quote: 'My scooter is a red Vespa.' }], idempotencyKey: 'fw4-y' });
  expect(y.result?.state, 'setup: Y is a saved memory').toBe('active');
  await expect.poll(() => lineStates('6290').includes('active'), { timeout: 60000, message: 'setup: the line is captured' }).toBe(true);
  const readable = holding('6290', "'active','candidate'");
  const forgot = await forgetWordsNow(b, 'Please forget my gym locker code.', ['6290']);
  // refused (FORGETOFFER :32233): the line holding X stays active, no record a bot reads lost it
  expect({ ...refusal(forgot), lost: holding('6290', "'active','candidate'") < readable, line: lineStates('6290').includes('active') }, 'FW4a refused with the core off, nothing forgotten').toEqual({ ...NEEDS_CORE, lost: false, line: true });
  await idleBot(b);
  const turn = await nextTurn(b, 'What is my gym locker code? And what scooter do I ride?');
  expect({ y: turn.frame.includes('Vespa') }, 'FW4a the same chat\'s next turn still has Y').toEqual({ y: true });
}, 300000);

// FW5/FW5c (the S3 born-forgotten guard) are removed with the guard: MAIN-RULING 2026-12-01T05:33:29Z keeps S3 only if a real turn
// re-saves X, and the r12 real Claude turns (RT1 dentist, RT2 locker) show none.
it('FW2 words forget, X and Y in one message with Y a saved memory (locker shape): when the door answers Y stays and is found, no active row holds X', async () => {
  const b = await bot('Forgettool words locker', { fullAccess: true, acknowledgeFullAccess: true });
  const y = await ordered(b, 'My locker code is 4417. My bike is a green Brompton.', '/api/internal/memory/save', { text: 'My bike is a green Brompton.', evidence: [{ quote: 'My bike is a green Brompton.' }], idempotencyKey: 'fw2-y' });
  expect(y.result?.state, 'setup: Y is a saved memory').toBe('active');
  await expect.poll(() => lineStates('4417').includes('active'), { timeout: 60000, message: 'setup: the line is captured' }).toBe(true);
  const forgot = await forgetWordsNow(b, 'Please forget my locker code.', ['4417']);
  // the anchor: forgotten by the owner's Forget, resting on exactly the bytes of X
  const anchor = row<{ id: string; words: string }>(`SELECT e.record_id AS id, CAST(substr(CAST(json_extract(v.payload,'$.text') AS BLOB), e.start_byte+1, e.end_byte-e.start_byte) AS TEXT) AS words
    FROM memory_evidence e JOIN memory_source_versions v ON v.source_id=e.source_id AND v.revision=e.source_revision
    JOIN memory_tombstones t ON t.target_type='record' AND t.target_id=e.record_id AND t.reason='owner-forget' WHERE e.record_id LIKE 'forget-words:%' AND v.payload LIKE '%4417%' LIMIT 1`);
  // refused (FORGETOFFER :32233): no owner-forget anchor rests on X, the line holding X stays active, Y is untouched
  expect({ ...refusal(forgot), line: lineStates('4417').includes('active'), anchor: anchor?.words, y: stateOf(y.result.candidateId), yForgotten: tombstoned(y.result.candidateId) },
    'FW2 refused with the core off, nothing forgotten').toEqual({ ...NEEDS_CORE, line: true, anchor: undefined, y: 'active', yForgotten: false });
  await idleBot(b);
  expect(await searchIds(b, 'What bike do I ride?', 'green Brompton'), 'FW2 Y is found').toContain(y.result.candidateId);
}, 300000);

it('FW6 words forget, X as a saved memory: that memory is forgotten whole when the door answers', async () => {
  const b = await bot('Forgettool words fact', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My gate code is 7731.', 'My gate code is 7731.', 'fw6-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  const forgot = await forgetWordsNow(b, 'Please forget my gate code.', ['7731']);
  expect({ ...refusal(forgot), tombstoned: tombstoned(x.result.candidateId), state: stateOf(x.result.candidateId) }, 'FW6 refused with the core off: the saved memory holding X stays').toEqual({ ...NEEDS_CORE, tombstoned: false, state: 'active' });
  await idleBot(b);
}, 300000);

it('FW9 words forget: a line of the bot\'s own notebook holding X is removed before the door answers, the other lines stay', async () => {
  const b = await bot('Forgettool words notebook', { fullAccess: true, acknowledgeFullAccess: true });
  const read = await api('GET', `/api/bots/${b.id}/memory`);
  expect((await api('PUT', `/api/bots/${b.id}/memory`, { text: '- Accountant: Ms Tavares\n- Bike: green Brompton\n', baseRevision: read.body.revision })).status, 'setup: the notebook holds X').toBe(200);
  const forgot = await forgetWordsNow(b, 'Please forget who my accountant is.', ['Tavares']);
  const text = String((await api('GET', `/api/bots/${b.id}/memory`)).body.text ?? '');
  expect({ ...refusal(forgot), x: text.includes('Tavares'), y: text.includes('green Brompton') }, 'FW9 refused with the core off: the notebook is not rewritten').toEqual({ ...NEEDS_CORE, x: true, y: true });
  await idleBot(b);
}, 300000);

it('FW13 words under 3 characters are refused; words that match nothing answer forgotten false and write nothing', async () => {
  const b = await bot('Forgettool words short', { fullAccess: true, acknowledgeFullAccess: true });
  const short = await forgetWordsNow(b, 'Forget it.', ['ab']);
  // with the core off the refusal comes first (forget-one.ts:216 precedes the length check), so short words get the same answer
  expect(refusal(short), 'FW13 short words refused with the core off').toEqual(NEEDS_CORE);
  await idleBot(b);
  const had = wordsAnchors();
  const none = await forgetWordsNow(b, 'Forget that place I never told you about.', ['Zanzibar']);
  expect({ ...refusal(none), forgotten: none.result?.forgotten, anchors: wordsAnchors() - had }, 'FW13 no match, refused with the core off, nothing written').toEqual({ ...NEEDS_CORE, forgotten: undefined, anchors: 0 });
  await idleBot(b);
}, 300000);

it('FW12 the same words forget asked twice: the second answers forgotten false and writes no new anchor', async () => {
  const b = await bot('Forgettool words twice', { fullAccess: true, acknowledgeFullAccess: true });
  await say(b, 'Please remember: my plumber is Mr Oyelaran.', 'Oyelaran');
  const had = wordsAnchors();
  const first = await forgetWordsNow(b, 'Please forget who my plumber is.', ['Oyelaran']);
  expect({ ...refusal(first), newAnchors: wordsAnchors() - had, line: lineStates('Oyelaran').includes('active') }, 'FW12 the first call, refused with the core off').toEqual({ ...NEEDS_CORE, newAnchors: 0, line: true });
  await idleBot(b);
  const second = await forgetWordsNow(b, 'Please forget who my plumber is.', ['Oyelaran']);
  expect({ ...refusal(second), newAnchors: wordsAnchors() - had, line: lineStates('Oyelaran').includes('active') }, 'FW12 the repeat, refused the same way').toEqual({ ...NEEDS_CORE, newAnchors: 0, line: true });
  await idleBot(b);
}, 300000);

it('FW10 a memory holding X in a scope shared with another bot is not touched by a words forget, and the door counts it as shared', async () => {
  const b = await bot('Forgettool words shared', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My studio door code is 6620.', 'My studio door code is 6620.', 'fw10-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  const scopeId = row<{ scope_id: string }>('SELECT scope_id FROM memory_records WHERE id=? AND version=1', x.result.candidateId)!.scope_id;
  const other = await bot('Forgettool words other bot');
  expect((await api('POST', '/api/memory/action', { action: 'bind', scopeId, subjectType: 'bot', subjectId: other.id })).status, 'setup: the owner shares the scope').toBe(200);
  const forgot = await forgetWordsNow(b, 'Please forget my studio code.', ['6620']);
  const text = row<{ text: string }>('SELECT text FROM memory_records WHERE id=? AND version=1', x.result.candidateId)?.text;
  // refused before any scope is read (FORGETOFFER :32233), so nothing is counted as shared either
  expect({ ...refusal(forgot), tombstoned: tombstoned(x.result.candidateId), state: stateOf(x.result.candidateId), text, shared: forgot.result?.shared }, 'FW10 refused with the core off: the shared memory is untouched').toEqual({ ...NEEDS_CORE, tombstoned: false, state: 'active', text: 'My studio door code is 6620.', shared: undefined });
  await idleBot(b);
}, 300000);

it('FW17 a words forget asked of one bot never edits another bot\'s notebook: only its own notebook loses the line', async () => {
  const b = await bot('Forgettool words own notebook', { fullAccess: true, acknowledgeFullAccess: true });
  const other = await bot('Forgettool words neighbour notebook', { fullAccess: true, acknowledgeFullAccess: true });
  const line = '- My dentist is Dr Okonjo at the Hillcrest practice.';
  for (const id of [b.id, other.id]) {
    const read = await api('GET', `/api/bots/${id}/memory`);
    expect((await api('PUT', `/api/bots/${id}/memory`, { text: `${line}\n- Bike: red Moulton\n`, baseRevision: read.body.revision })).status, 'setup: both notebooks hold the line').toBe(200);
  }
  const x = await save(b, 'My dentist is Dr Okonjo at the Hillcrest practice.', 'My dentist is Dr Okonjo at the Hillcrest practice.', 'fw17-x');
  expect(x.result?.state, 'setup: X is a saved memory of this bot').toBe('active');
  const forgot = await forgetWordsNow(b, 'Please forget who my dentist is.', ['Okonjo']);
  expect({ ...refusal(forgot), x: tombstoned(x.result.candidateId), own: String((await api('GET', `/api/bots/${b.id}/memory`)).body.text ?? '').includes('Okonjo'), other: String((await api('GET', `/api/bots/${other.id}/memory`)).body.text ?? '').includes('Okonjo') },
    'FW17 refused with the core off: neither notebook is edited').toEqual({ ...NEEDS_CORE, x: false, own: true, other: true });
  await idleBot(b);
}, 300000);

// OPUS-DESIGN q1024-forgetdesign H1-H3 (q1024-forgetdesign-rv-r2/REVIEW.md, board :12193). Every assert is read right after the door answers.
const notebookText = async (b: Bot) => String((await api('GET', `/api/bots/${b.id}/memory`)).body.text ?? '');
async function setNotebook(b: Bot, text: string) {
  const read = await api('GET', `/api/bots/${b.id}/memory`);
  expect((await api('PUT', `/api/bots/${b.id}/memory`, { text, baseRevision: read.body.revision })).status, 'setup: the notebook is written').toBe(200);
}
it('FW24 words=[Sam] forgets Sam as a whole word only: memories, chat lines and notebook lines holding "same" or "sample" stay', async () => {
  const b = await bot('Forgettool words boundary', { fullAccess: true, acknowledgeFullAccess: true });
  await say(b, 'Please remember: my brother is called Sam.', 'called Sam');
  const y = await save(b, 'The sample kit is the same blue one as before.', 'The sample kit is the same blue one as before.', 'fw24-y');
  expect(y.result?.state, 'setup: Y (same/sample) is a saved memory').toBe('active');
  await expect.poll(() => lineStates('sample kit').includes('active'), { timeout: 60000, message: 'setup: the same/sample line is captured' }).toBe(true);
  await setNotebook(b, '- Brother: Sam\n- Same gym as last year\n- Sample order: twelve boxes\n');
  const forgot = await forgetWordsNow(b, 'Please forget my brother\'s name.', ['Sam']);
  const text = await notebookText(b);
  expect({ ...refusal(forgot), xLines: lineStates('called Sam').includes('active'), yLine: lineStates('sample kit').length > 0 && lineStates('sample kit').every(state => state === 'active'), yMemory: stateOf(y.result.candidateId), yForgotten: tombstoned(y.result.candidateId),
    notebookX: text.includes('Brother: Sam'), notebookSame: text.includes('Same gym as last year'), notebookSample: text.includes('Sample order: twelve boxes') },
    'FW24 refused with the core off: Sam, same and sample all stay').toEqual({ ...NEEDS_CORE, xLines: true, yLine: true, yMemory: 'active', yForgotten: false, notebookX: true, notebookSame: true, notebookSample: true });
  await idleBot(b);
  // and once the asking turn has ended (on a build that forgets later, at turn end): "same" and "sample" still stay
  const after = await notebookText(b);
  expect({ yLine: lineStates('sample kit').length > 0 && lineStates('sample kit').every(state => state === 'active'), yMemory: stateOf(y.result.candidateId), notebookSame: after.includes('Same gym as last year'), notebookSample: after.includes('Sample order: twelve boxes') },
    'FW24 after the turn: same/sample never forgotten').toEqual({ yLine: true, yMemory: 'active', notebookSame: true, notebookSample: true });
}, 300000);

it('FW25 a words forget reports every removed notebook line in alsoSaid, the words masked, with no count cap', async () => {
  const b = await bot('Forgettool words alsosaid', { fullAccess: true, acknowledgeFullAccess: true });
  await setNotebook(b, Array.from({ length: 25 }, (_, i) => `- Kestrel note ${i}: keep the blue folder ${i}`).join('\n') + '\n- Bike: green Brompton\n');
  const forgot = await forgetWordsNow(b, 'Please forget everything about Kestrel.', ['Kestrel']);
  const notebook = await notebookText(b);
  expect({ ...refusal(forgot), alsoSaid: forgot.result?.alsoSaid, kept: Array.from({ length: 25 }, (_, i) => notebook.includes(`- Kestrel note ${i}: keep the blue folder ${i}`)).filter(Boolean).length },
    'FW25 refused with the core off: no line is reported or removed').toEqual({ ...NEEDS_CORE, alsoSaid: undefined, kept: 25 });
  expect(notebook, 'FW25 Y stays in the notebook').toContain('green Brompton');
  await idleBot(b);
}, 300000);

it('FW26 the {handle} forget also takes the memory\'s line out of the bot\'s own notebook before the door answers; other lines stay', async () => {
  const b = await bot('Forgettool handle notebook', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My dentist is Dr Okafor.', 'My dentist is Dr Okafor.', 'fw26-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  await setNotebook(b, '- My dentist is Dr Okafor.\n- Bike: green Brompton\n');
  const forgot = await forgetNow(b, 'Forget who my dentist is.', { handleFor: 'Dr Okafor' });
  const text = await notebookText(b);
  expect({ forgotten: forgot.result?.forgotten, stored: forgot.result?.stored, done: forgot.result?.done, tombstoned: tombstoned(x.result.candidateId), notebookX: text.includes('Okafor'), notebookY: text.includes('green Brompton') },
    'FW26 by handle, when the door answers').toEqual({ forgotten: false, stored: true, done: false, tombstoned: true, notebookX: false, notebookY: true });
  await idleBot(b);
}, 300000);

it('FW26b the {handle}/{id} forget of a short memory (a name) also takes the notebook line holding it; other lines stay', async () => {
  const b = await bot('Forgettool handle short', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My brother is Kai Lund.', 'Kai Lund', 'fw26b-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  await setNotebook(b, '- Brother: Kai Lund\n- Bike: green Brompton\n');
  // the {handle} and {id} forms share this path after the handle is resolved (memory/routes.ts)
  const forgot = await forgetNow(b, 'Forget my brother\'s name.', { body: { id: x.result.candidateId, version: 1 } });
  const text = await notebookText(b);
  expect({ forgotten: forgot.result?.forgotten, stored: forgot.result?.stored, done: forgot.result?.done, tombstoned: tombstoned(x.result.candidateId), notebookX: text.includes('Kai Lund'), notebookY: text.includes('green Brompton') },
    'FW26b by handle, a short memory, when the door answers').toEqual({ forgotten: false, stored: true, done: false, tombstoned: true, notebookX: false, notebookY: true });
  await idleBot(b);
}, 300000);

it('FW26c the {id} forget of a memory under 3 characters (a name) also takes the notebook line holding it as a whole word; other lines stay', async () => {
  const b = await bot('Forgettool id two letters', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My brother is Li.', 'Li', 'fw26c-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  await setNotebook(b, '- Brother: Li\n- Friend: Lisa\n- Bike: green Brompton\n');
  const forgot = await forgetNow(b, 'Forget my brother\'s name.', { body: { id: x.result.candidateId, version: 1 } });
  const text = await notebookText(b);
  expect({ forgotten: forgot.result?.forgotten, stored: forgot.result?.stored, done: forgot.result?.done, tombstoned: tombstoned(x.result.candidateId), notebookX: text.includes('Brother: Li\n'), lisa: text.includes('Friend: Lisa'), notebookY: text.includes('green Brompton') },
    'FW26c by id, a two-letter memory, when the door answers').toEqual({ forgotten: false, stored: true, done: false, tombstoned: true, notebookX: false, lisa: true, notebookY: true });
  await idleBot(b);
}, 300000);

// MAIN-RULING 2026-12-01T07:03:42Z: the store commits FIRST, then the notebook is rewritten (re-read right before the write); no undo; a
// notebook that could not be cleaned is said plainly; a failure between the commit and the rename leaves X only in the notebook and the next
// forget with the same words cleans it.
const failNotebook = (on: boolean) => on ? writeFileSync(dataFile('fw-notebook-fail'), '1') : rmSync(dataFile('fw-notebook-fail'), { force: true });
it('FW26d a Forget by id of a two-letter memory keeps a set-aside record that also holds another fact, and says it is left', async () => {
  const b = await bot('Forgettool id set aside', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My brother is Li.', 'Li', 'fw26d-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  const copies = ['Brother: Li. Bike: green Brompton.', 'Li'].map((text, i) => JSON.stringify({ id: 'fw26d-' + i, version: 1, state: 'active', text }));
  const place = openSetAsidePlace(dataFile(SET_ASIDE_FILE));
  try { copies.forEach((body, i) => place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_ASSERTION','memory_records',?,?)").run(2600 + i, body)); } finally { place.close(); }
  const left = () => { const db = new DatabaseSync(dataFile(SET_ASIDE_FILE), { readOnly: true }); try { return db.prepare("SELECT body FROM set_aside WHERE row_id IN (2600,2601) ORDER BY row_id").all().map(entry => entry.body); } finally { db.close(); } };
  const forgot = await forgetNow(b, 'Forget my brother\'s name.', { body: { id: x.result.candidateId, version: 1 } });
  await idleBot(b);
  await expect.poll(left, { timeout: 15000 }).not.toContain(copies[1]);
  expect.soft(left(), 'the mixed record stays').toEqual([copies[0]]);
  expect.soft(forgot.result, 'the answer says a copy is left').toMatchObject({ forgotten: false, done: false, pending: expect.arrayContaining(['set-aside-copy']) });
}, 300000);

it('FW26e a Settings Forget of a record that begins with a number also takes the notebook line quoting it', async () => {
  const b = await bot('Forgettool numbered record', { fullAccess: true, acknowledgeFullAccess: true });
  const saved = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'fw26e-address', text: '123 Main Street Springfield Ohio' });
  expect(saved.status).toBe(200);
  await setNotebook(b, '- Address: 123 Main Street Springfield Ohio\n- Office: 45 Main Street Springfield Ohio\n- Bike: green Brompton\n');
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: saved.body.record.id })).status).toBe(200);
  const text = await notebookText(b);
  expect({ quoted: text.includes('123 Main'), office: text.includes('45 Main Street Springfield Ohio'), bike: text.includes('green Brompton') }).toEqual({ quoted: false, office: true, bike: true });
}, 300000);

it('FW26f a Settings Forget of a line that begins with a long number keeps a set-aside record with the same words after another number', async () => {
  const saved = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'fw26f-gate', text: '60418. Gate code' });
  expect(saved.status).toBe(200);
  const copies = ['317. Gate code', '60418. Gate code'].map((text, i) => JSON.stringify({ id: 'fw26f-' + i, version: 1, state: 'active', text }));
  const place = openSetAsidePlace(dataFile(SET_ASIDE_FILE));
  try { copies.forEach((body, i) => place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_ASSERTION','memory_records',?,?)").run(2610 + i, body)); } finally { place.close(); }
  const left = () => { const db = new DatabaseSync(dataFile(SET_ASIDE_FILE), { readOnly: true }); try { return db.prepare("SELECT body FROM set_aside WHERE row_id IN (2610,2611) ORDER BY row_id").all().map(entry => entry.body); } finally { db.close(); } };
  expect((await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: saved.body.record.id })).status).toBe(200);
  await expect.poll(left, { timeout: 15000 }).not.toContain(copies[1]);
  expect(left(), 'the other number stays').toEqual([copies[0]]);
}, 300000);

it('FW27 a words forget whose notebook write fails: the store is forgotten, the answer says the notebook was not cleaned; the next forget cleans it', async () => {
  const b = await bot('Forgettool notebook fails', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My locker code is 5582.', 'My locker code is 5582.', 'fw27-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  await expect.poll(() => lineStates('5582').includes('active'), { timeout: 60000, message: 'setup: the line is captured' }).toBe(true);
  await setNotebook(b, '- Locker: 5582\n- Bike: green Brompton\n');
  failNotebook(true);
  let forgot: { status: number; result: any };
  try { forgot = await forgetWordsNow(b, 'Please forget my locker code.', ['5582']); } finally { failNotebook(false); }
  const text = await notebookText(b);
  // refused before the store or the notebook is reached (FORGETOFFER :32233); the failing notebook write is FW28/FW30's ({handle}/{id})
  expect({ ...refusal(forgot), tombstoned: tombstoned(x.result.candidateId), line: lineStates('5582').includes('active'), notebookCleaned: forgot.result?.notebookCleaned, notebookX: text.includes('5582') },
    'FW27 refused with the core off, the store and notebook untouched').toEqual({ ...NEEDS_CORE, tombstoned: false, line: true, notebookCleaned: undefined, notebookX: true });
  await idleBot(b);
  const again = await forgetWordsNow(b, 'Please forget my locker code, again.', ['5582']);
  const after = await notebookText(b);
  expect({ ...refusal(again), tombstoned: tombstoned(x.result.candidateId), notebookX: after.includes('5582'), notebookY: after.includes('green Brompton') },
    'FW27 the next words forget is refused the same way').toEqual({ ...NEEDS_CORE, tombstoned: false, notebookX: true, notebookY: true });
  await idleBot(b);
}, 300000);

it('FW28 a {handle} forget whose notebook write fails: the memory is forgotten and the answer says the notebook was not cleaned', async () => {
  const b = await bot('Forgettool handle notebook fails', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My dentist is Dr Mbeki.', 'My dentist is Dr Mbeki.', 'fw28-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  await setNotebook(b, '- My dentist is Dr Mbeki.\n- Bike: green Brompton\n');
  failNotebook(true);
  let forgot: { status: number; result: any };
  try { forgot = await forgetNow(b, 'Forget who my dentist is.', { handleFor: 'Dr Mbeki' }); } finally { failNotebook(false); }
  const text = await notebookText(b);
  expect({ status: forgot.status, forgotten: forgot.result?.forgotten, stored: forgot.result?.stored, done: forgot.result?.done, tombstoned: tombstoned(x.result.candidateId), notebookCleaned: forgot.result?.notebookCleaned, said: /could not be cleaned/.test(String(forgot.result?.note)), notebookY: text.includes('green Brompton') },
    'FW28 a failed notebook write after the commit, by handle').toEqual({ status: 200, forgotten: false, stored: false, done: false, tombstoned: true, notebookCleaned: false, said: true, notebookY: true });
  await idleBot(b);
}, 300000);

/** The bot's notebook file on disk (the one holding `sentinel`): what its engine edits with its own file tools. */
function notebookFile(sentinel: string): string;
function notebookFile(sentinel: string, count: number): string[];
function notebookFile(sentinel: string, count?: number): string | string[] {
  const root = fixture.info.dataDir;
  const found = (readdirSync(root, { recursive: true }) as string[]).map(name => join(root, name)).filter(file => file.endsWith('MEMORY.md') && readFileSync(file, 'utf8').includes(sentinel));
  expect(found.length, 'setup: one notebook file holds the sentinel').toBe(count ?? 1);
  return count === undefined ? found[0]! : found;
}
it('FW29 a bot edit of the notebook made while a forget runs survives a forget whose commit fails; nothing is half-forgotten', async () => {
  const b = await bot('Forgettool bot edit', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My safe code is 6093.', 'My safe code is 6093.', 'fw29-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  // the {id} forget takes the notebook lines holding the memory's own text (FW26), so the notebook line holds it
  await setNotebook(b, '- My safe code is 6093.\n- Bike: green Brompton fw29\n');
  writeFileSync(dataFile('fw-botedit.json'), JSON.stringify({ file: notebookFile('green Brompton fw29'), line: '- Gym: Thursdays at seven\n' }));
  // the forget transaction's COMMIT fails (a deferred foreign key the forget's own tombstone breaks): the store rolls back
  const rw = new DatabaseSync(dataFile('messages.db'));
  try { rw.exec("PRAGMA busy_timeout=5000; CREATE TABLE fw_parent(id TEXT PRIMARY KEY); CREATE TABLE fw_child(p TEXT REFERENCES fw_parent(id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER fw_commit_fails AFTER INSERT ON memory_tombstones BEGIN INSERT INTO fw_child VALUES('none'); END;"); } finally { rw.close(); }
  let forgot: { status: number; result: any };
  // FORGETOFFER :32233: a words forget is refused with the core off before any transaction opens; the {id} forget is the one that runs
  // there, through the same commit-then-notebook path (FW26b), so it drives this case
  try { forgot = await forgetNow(b, 'Please forget my safe code.', { body: { id: x.result.candidateId, version: 1 } }); }
  finally { const db = new DatabaseSync(dataFile('messages.db')); try { db.exec('PRAGMA busy_timeout=5000; DROP TRIGGER IF EXISTS fw_commit_fails; DROP TABLE IF EXISTS fw_child; DROP TABLE IF EXISTS fw_parent;'); } finally { db.close(); } }
  const text = await notebookText(b);
  expect({ answered: forgot.status !== 200, edited: existsSync(dataFile('fw-botedit.json')) === false, botEdit: text.includes('Gym: Thursdays at seven'), notebookX: text.includes('6093'), tombstoned: tombstoned(x.result.candidateId) },
    'FW29 a forget whose commit failed').toEqual({ answered: true, edited: true, botEdit: true, notebookX: true, tombstoned: false });
  await idleBot(b);
  const again = await forgetNow(b, 'Please forget my safe code, again.', { body: { id: x.result.candidateId, version: 1 } });
  const after = await notebookText(b);
  expect({ forgotten: again.result?.forgotten, stored: again.result?.stored, done: again.result?.done, tombstoned: tombstoned(x.result.candidateId), botEdit: after.includes('Gym: Thursdays at seven'), notebookX: after.includes('6093'), notebookY: after.includes('green Brompton') },
    'FW29 the next forget: X gone, the bot edit stays').toEqual({ forgotten: false, stored: true, done: false, tombstoned: true, botEdit: true, notebookX: false, notebookY: true });
  await idleBot(b);
}, 300000);

it('FW30 a {id} forget repeated after its notebook write failed says plainly the notebook may still hold the words and names the call that cleans them', async () => {
  const b = await bot('Forgettool handle repeat', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My dentist is Dr Achebe.', 'My dentist is Dr Achebe.', 'fw30-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  await setNotebook(b, '- My dentist is Dr Achebe.\n- Bike: green Brompton\n');
  failNotebook(true);
  try {
    const before = results().length, body = { id: x.result.candidateId, version: 1 };
    const first = await forgetNow(b, 'Forget who my dentist is.', { body }, [{ path: '/api/internal/memory/forget', body }]);
    expect(first.result).toMatchObject({ notebookCleaned: false, stored: false, done: false, forgotten: false });
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 2);
    expect(results()[before + 1]).toMatchObject({ status: 200, result: { stored: false, done: false, forgotten: false, notebookCleaned: false, pending: expect.arrayContaining(['notebook']) } });
    expect(await notebookText(b)).toContain('Achebe');
  } finally { failNotebook(false); }
  await idleBot(b);
  // The turn's final pass now has a writable notebook.
  expect(await notebookText(b)).toBe('- Bike: green Brompton\n');
  const repeat = await forgetNow(b, 'Forget who my dentist is, again.', { body: { id: x.result.candidateId, version: 1 } });
  expect({ status: repeat.status, forgotten: repeat.result?.forgotten, stored: repeat.result?.stored, done: repeat.result?.done, tombstoned: tombstoned(x.result.candidateId), notebook: /already removed\. .*may still be in your notebook\./.test(String(repeat.result?.note)), namesWords: /memory_forget with words/.test(String(repeat.result?.note)) },
    'FW30 the repeated forget answer after the notebook was cleaned (FORGETOFFER :32233)').toEqual({ status: 200, forgotten: false, stored: true, done: false, tombstoned: true, notebook: true, namesWords: false });
  await idleBot(b);
  expect((await api('POST', '/api/memory/action', { action: 'forget-retry' })).status).toBe(200);
  await setNotebook(b, '- My dentist is Dr Achebe.\n- Bike: green Brompton\n');
  // A refused words call preserves the owner's later edit.
  const words = await forgetWordsNow(b, 'Please forget my dentist\'s name.', ['Achebe']);
  const text = await notebookText(b);
  expect({ ...refusal(words), notebookX: text.includes('Achebe'), notebookY: text.includes('green Brompton') }, 'FW30 a words forget is refused with the core off').toEqual({ ...NEEDS_CORE, notebookX: true, notebookY: true });
  await idleBot(b);
}, 300000);

// MAIN-RULING 2026-12-01T08:08:01Z (peer comparison: Hermes, OpenClaw, OpenMausBot, mem0): items (1)-(5), each through the memory_forget door
// on the booted server, driven by the owner's typed line in the bot's own chat (forgetNow).
it('FW31 words forget also rewrites the bot\'s topic notes: a line of memory/people.md holding X goes, the other lines stay', async () => {
  const b = await bot('Forgettool words topic note', { fullAccess: true, acknowledgeFullAccess: true });
  const read = await api('GET', `/api/bots/${b.id}/memory`);
  expect((await api('PUT', `/api/bots/${b.id}/memory`, { text: '- People notes: see memory/people.md (fw31)\n', baseRevision: read.body.revision })).status, 'setup: the notebook').toBe(200);
  writeFileSync(join(notebookFile('(fw31)'), '..', 'memory', 'people.md'), '# People\n- Dentist: Dr Okafor, Tuesdays\n- Bike shop: green Brompton on Mill Lane\n');
  expect(String((await api('GET', `/api/bots/${b.id}/memory/topics/people.md`)).body.text), 'setup: the topic note holds X').toContain('Okafor');
  const forgot = await forgetWordsNow(b, 'Please forget who my dentist is.', ['Okafor']);
  const text = String((await api('GET', `/api/bots/${b.id}/memory/topics/people.md`)).body.text);
  expect({ ...refusal(forgot), x: text.includes('Okafor'), y: text.includes('green Brompton'), alsoSaid: forgot.result?.alsoSaid },
    'FW31 refused with the core off: memory/people.md is not rewritten').toEqual({ ...NEEDS_CORE, x: true, y: true, alsoSaid: undefined });
  await idleBot(b);
}, 300000);

it('FW32 the matcher folds like OpenMausBot (NFKC, case, curly quotes) on lines and notebook; JOSÉ/José, NFD/NFC é, O’Brien/O\'Brien, final sigma go, Sam never takes same/sample', async () => {
  const b = await bot('Forgettool words fold', { fullAccess: true, acknowledgeFullAccess: true });
  // one row per ruling witness: the line said (owner), its notebook line, and a word of it that is not X (the row's probe)
  const rows = [
    { line: 'Please remember: my manager is JOSÉ Alvarez.', note: '- Manager: JOSÉ Alvarez', probe: 'Alvarez', goes: true },
    { line: 'Please remember: my GP is Dr Renée Laval.', note: '- GP: Dr Renée Laval', probe: 'Laval', goes: true },
    { line: 'Please remember: my landlord is Mr O’Brien from Leeds.', note: '- Landlord: Mr O’Brien, Leeds', probe: 'Leeds', goes: true },
    { line: 'Please remember: my tutor is Mr \u03A0\u03B1\u03C0\u03B1\u03B4\u03CC\u03C0\u03BF\u03C5\u03BB\u03BF\u03C2 from Patras.', note: '- Tutor: \u03A0\u03B1\u03C0\u03B1\u03B4\u03CC\u03C0\u03BF\u03C5\u03BB\u03BF\u03C2, Patras', probe: 'Patras', goes: true },
    { line: 'Please remember: the same sample sits in the blue freezer.', note: '- Freezer: the same sample, blue', probe: 'freezer', goes: false },
  ];
  for (const r of rows) await say(b, r.line, r.probe);
  const read = await api('GET', `/api/bots/${b.id}/memory`);
  expect((await api('PUT', `/api/bots/${b.id}/memory`, { text: rows.map(r => r.note).join('\n') + '\n', baseRevision: read.body.revision })).status, 'setup: the notebook').toBe(200);
  const forgot = await forgetWordsNow(b, 'Please forget those names.', ['José', 'Renée', "O'Brien", '\u03A0\u0391\u03A0\u0391\u0394\u038C\u03A0\u039F\u03A5\u039B\u039F\u03A3', 'Sam']);
  const notebook = String((await api('GET', `/api/bots/${b.id}/memory`)).body.text ?? '');
  const seen = rows.map(r => ({ probe: r.probe, lineEnded: lineStates(r.probe).some(state => state === 'deleted'), noteGone: !notebook.includes(r.note) }));
  expect({ ...refusal(forgot), rows: seen }, 'FW32 refused with the core off: no folded form is forgotten')
    .toEqual({ ...NEEDS_CORE, rows: rows.map(r => ({ probe: r.probe, lineEnded: false, noteGone: false })) });
  await idleBot(b);
}, 300000);

it('FW33 an engine session that never got a disclosure receipt for X (X only typed in the chat) is not resumed after the words forget', async () => {
  const b = await bot('Forgettool words session', { fullAccess: true, acknowledgeFullAccess: true }, 'memsession');
  await say(b, 'Please remember: my gym locker code is 7731.', '7731');
  const before = await nextTurn(b, 'Thanks, carry on.');
  expect(before.resumed && !before.sessionReset, 'setup: this engine resumes its session in this chat').toBe(true);
  const forgot = await forgetWordsNow(b, 'Please forget my gym locker code.', ['7731']);
  expect({ ...refusal(forgot), line: lineStates('7731').includes('active') }, 'FW33 refused with the core off, the line holding X stays').toEqual({ ...NEEDS_CORE, line: true });
  await idleBot(b);
  // nothing was forgotten, so nothing owes this session a reset: the engine resumes it as before the refused call
  const turn = await nextTurn(b, 'What is my gym locker code?');
  expect({ resumed: turn.resumed && !turn.sessionReset }, 'FW33 the same chat\'s next turn').toEqual({ resumed: true });
}, 300000);

it('FW35 background learning never saves a forgotten phrase again: a later reply that says X is not quoted into the next checkpoint', async () => {
  const b = await bot('Forgettool words relearn', { fullAccess: true, acknowledgeFullAccess: true });
  await say(b, 'Please remember: my accountant is Ms Tavares.', 'Tavares');
  const had = wordsAnchors();
  const forgot = await forgetWordsNow(b, 'Please forget my accountant.', ['Tavares']);
  // refused with the core off (FORGETOFFER :32233): no forgotten phrase exists for background learning to keep out, and the line stays
  expect({ ...refusal(forgot), newAnchors: wordsAnchors() - had, line: lineStates('Tavares').includes('active') }, 'FW35 refused with the core off, nothing forgotten').toEqual({ ...NEEDS_CORE, newAnchors: 0, line: true });
  await idleBot(b);
}, 300000);

for (const kind of ['record', 'empty', 'replay']) {
  it(`H130-legacy-${kind} the memory tool keeps a safety copy pending even on a repeated call`, async () => {
    const b = await bot(`Forgettool safety ${kind}`, { fullAccess: true, acknowledgeFullAccess: true });
    const text = 'My bicycle is painted sea green.';
    const saved = await save(b, text, text, `safety-${kind}`);
    expect(saved.result?.state).toBe('active');
    const id = saved.result.candidateId;
    if (kind === 'empty') {
      const db = new DatabaseSync(dataFile('messages.db'), { timeout: 5000 });
      try { expect(db.prepare("UPDATE memory_records SET text='' WHERE id=? AND version=1").run(id).changes).toBe(1); }
      finally { db.close(); }
    }
    const ask = () => ordered(b, 'Forget the paint colour.', '/api/internal/memory/forget', { id, version: 1 });
    if (kind === 'replay') expect((await ask()).result).toMatchObject({ stored: true, done: false, forgotten: false });
    const place = join(dataDirLeasePaths(fixture.info.dataDir).canonicalDataDir, 'memcore.db.corrupt-1740000000000');
    writeFileSync(place, text);
    try {
      const reply = await ask();
      expect({ status: reply.status, gone: tombstoned(id), replay: /already removed/.test(reply.result?.note) })
        .toEqual({ status: 200, gone: true, replay: kind === 'replay' });
      expect([['engine-sessions', 'rescue-copy'], ['engine-sessions', 'derived-cleanup', 'rescue-copy']]).toContainEqual(reply.result?.pending);
      expect({ stored: reply.result?.stored, done: reply.result?.done, forgotten: reply.result?.forgotten, copies: reply.result?.rescueCopies, original: readFileSync(place, 'utf8') }, `H130-legacy-${kind}`)
        .toEqual({ stored: false, done: false, forgotten: false, copies: [{ place }], original: text });
    } finally { rmSync(place, { force: true }); await api('DELETE', `/api/bots/${b.id}`); }
  }, 120000);
}

// FORGETTOOLKILL (q1026-winreds-b, 1.0.27): the {handle}/{id} forget saves its mark for the asking bot in its own commit, so a crash or a failed
// write between that commit and the notebook pass is finished by the next start, before any turn, in that bot's notes only and once.
const restarted = async () => {
  await fixture.restart();
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret')).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
};
it('notebook turn 2', async () => {
  const b = await bot('Garden bed', { fullAccess: true, acknowledgeFullAccess: true });
  const line = 'The garden pond is below the gate.', rest = 'The garden fence is low.\n';
  const saved = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'fixture-pond', text: line });
  expect(saved.status).toBe(200);
  await setNotebook(b, line + '\n' + rest);
  const file = notebookFile(rest), aside = dataFile('pond.md');
  renameSync(file, aside);
  const press = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: saved.body.record.id });
  expect.soft(press.status).toBe(503);
  const retry = () => api('POST', '/api/memory/action', { action: 'forget-retry' });
  await nextTurn(b, 'Describe the fence.');
  expect.soft((await retry()).body.forget.bots.map((bot: Bot) => bot.id)).toContain(b.id);
  renameSync(aside, file);
  expect((await retry()).status).toBe(200);
  expect(readFileSync(file, 'utf8')).toBe(rest);
}, 300000);

it('notebook turn 1', async () => {
  const b = await bot('Garden turn', { fullAccess: true, acknowledgeFullAccess: true });
  const line = 'The garden bench is under the cedar.', rest = 'The garden gate is green.\n';
  const saved = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'fixture-cedar', text: line });
  expect(saved.status).toBe(200);
  await setNotebook(b, line + '\n' + rest);
  const file = notebookFile(rest), before = results().length;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ steps: [{ frame: true }, { wait: 8000 }] }));
  expect((await api('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: 'Describe the garden.' })).status).toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  const answer = await api('POST', '/api/memory/action', { action: 'forget', kind: 'record', id: saved.body.record.id, revision: 1 });
  expect(answer.status).toBe(200);
  expect(answer.body).toMatchObject({ stored: false, derivedCleanup: 'pending', pending: expect.arrayContaining(['turn']) });
  expect(readFileSync(file, 'utf8')).toBe(rest);
  expect(await busy(b)).toBe(true);
  writeFileSync(file, rest + line + '\nGarden notes. ' + line + '\n');
  await idleBot(b);
  expect.soft(readFileSync(file, 'utf8')).toBe(rest + 'Garden notes.\n');
  await restarted();
  expect(readFileSync(file, 'utf8')).toBe(rest + 'Garden notes.\n');
}, 300000);

const CUT_OFF = [
  { name: 'a sentence, as a heading and inside a longer line too', said: 'My dentist is Dr Soyinka.', text: 'My dentist is Dr Soyinka.',
    gone: ['- My dentist is Dr Soyinka.', '- MY DENTIST IS DR SOYINKA', '## My dentist is Dr Soyinka.', '- Note: my dentist is Dr Soyinka, call on Tuesday'], kept: ['- Bike: green Brompton fw41a'] },
  { name: 'a number, never a line that differs from it only by its list number', said: 'My gate code is 60418.', text: '60418',
    gone: ['60418. Gate code'], kept: ['93752. Gate code', '- Case 604187 is open', '- Bike: green Brompton fw41b'] },
  { name: 'a memory of two short lines, one written another way', said: 'My boat is Merlin and its berth is North.', text: 'Boat is Merlin\nBerth is North',
    gone: ['- **BOAT IS MERLIN**', 'Berth is North'], kept: ['- Boat is Merlin blue', '- Bike: green Brompton fw41c'] },
];
for (const [index, shape] of CUT_OFF.entries()) it(`FW41 the server dies between the {id} forget's commit and its notebook pass: the next start finishes it in that bot's notes, once (${shape.name})`, async () => {
  const b = await bot(`Forgettool cut off ${index}`, { fullAccess: true, acknowledgeFullAccess: true }), other = await bot(`Forgettool bystander ${index}`);
  const x = await save(b, shape.said, shape.text, `fw41-${index}`);
  expect(x.result?.state, 'setup: active').toBe('active');
  const full = [...shape.gone, ...shape.kept, ''].join('\n'), clean = [...shape.kept, ''].join('\n');
  for (const one of [b, other]) await setNotebook(one, full);
  const topics = join(notebookFile(shape.kept.at(-1)!, 2).find(file => file.includes(b.id))!, '..', 'memory');
  mkdirSync(topics, { recursive: true }); writeFileSync(join(topics, 'people.md'), full);
  const notes = async () => ({ book: await notebookText(b), topic: readFileSync(join(topics, 'people.md'), 'utf8'), other: await notebookText(other) });
  writeFileSync(dataFile('fw-notebook-kill'), '1');
  const pid = fixture.info.pid;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ path: '/api/internal/memory/forget', body: { id: x.result.candidateId, version: 1 } }));
  await api('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: 'Please forget that.' }).catch(() => undefined);
  await expect.poll(() => { try { process.kill(pid, 0); return 'running'; } catch { return 'gone'; } }, { timeout: 60000, message: 'setup: the server was killed' }).toBe('gone');
  // preconditions: the kill landed after the commit and before the first notebook save
  expect({ armed: existsSync(dataFile('fw-notebook-kill')), tombstoned: tombstoned(x.result.candidateId), topic: readFileSync(join(topics, 'people.md'), 'utf8') }, 'setup: committed, notes not cleaned')
    .toEqual({ armed: false, tombstoned: true, topic: full });
  await restarted();
  expect(await notes(), 'FW41 the next start finishes the forget in the asking bot\'s notes only').toEqual({ book: clean, topic: clean, other: full });
  const pending = (await api('GET', '/api/memory/status')).body.forget;
  expect(pending.pending).toContain('turn');
  expect(pending.bots.map((bot: Bot) => bot.id)).not.toContain(b.id);
  // once: a line written again later is not taken by a later start
  await setNotebook(b, full);
  await restarted();
  expect((await notes()).book, 'FW41 once').toBe(full);
}, 300000);

it.each(['16', '15'])('FW45 the same kill, then the step back --to %s instead of a start: no older release finishes it, so the step back does, in that bot\'s notes only', async to => {
  const b = await bot(`Forgettool step back ${to}`, { fullAccess: true, acknowledgeFullAccess: true }), other = await bot(`Forgettool step back bystander ${to}`);
  const x = await save(b, `My dentist is Dr Achebe${to}.`, `My dentist is Dr Achebe${to}.`, `fw45-${to}`);
  expect(x.result?.state, 'setup: active').toBe('active');
  const kept = `- Bike: green Brompton fw45${to}\n`, full = `- My dentist is Dr Achebe${to}.\n- Note: my dentist is Dr Achebe${to}, call on Tuesday\n${kept}`;
  for (const one of [b, other]) await setNotebook(one, full);
  const places = notebookFile(`green Brompton fw45${to}`, 2), own = places.find(file => file.includes(b.id))!, others = places.find(file => file.includes(other.id))!;
  writeFileSync(dataFile('fw-notebook-kill'), '1');
  const pid = fixture.info.pid;
  writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ path: '/api/internal/memory/forget', body: { id: x.result.candidateId, version: 1 } }));
  await api('POST', `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: 'Please forget that.' }).catch(() => undefined);
  await expect.poll(() => { try { process.kill(pid, 0); return 'running'; } catch { return 'gone'; } }, { timeout: 60000, message: 'setup: the server was killed' }).toBe('gone');
  expect({ tombstoned: tombstoned(x.result.candidateId), own: readFileSync(own, 'utf8') }, 'setup: committed, notes not cleaned').toEqual({ tombstoned: true, own: full });
  const ran = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/installation-recovery.ts', import.meta.url)), 'memory-downgrade', '--data-dir', fixture.info.dataDir, '--to', to], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' }, timeout: 120000 });
  expect({ status: ran.status, own: readFileSync(own, 'utf8'), other: readFileSync(others, 'utf8') }, ran.stderr.slice(0, 800)).toEqual({ status: 0, own: kept, other: full });
  await restarted();
}, 300000);

it('FW42 a notebook write that failed is finished by a later start; a start that cannot write it either still starts and keeps the mark', async () => {
  const b = await bot('Forgettool failed then start', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My dentist is Dr Emecheta.', 'My dentist is Dr Emecheta.', 'fw42-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  const full = '- My dentist is Dr Emecheta.\n- Bike: green Brompton fw42\n';
  await setNotebook(b, full);
  failNotebook(true);
  try {
    const forgot = await forgetNow(b, 'Forget who my dentist is.', { body: { id: x.result.candidateId, version: 1 } });
    expect({ tombstoned: tombstoned(x.result.candidateId), cleaned: forgot.result?.notebookCleaned }, 'setup: forgotten, notebook not cleaned').toEqual({ tombstoned: true, cleaned: false });
    await idleBot(b);
    await restarted();
    expect(await notebookText(b), 'FW42 a start that cannot write the notebook still starts').toBe(full);
  } finally { failNotebook(false); }
  await restarted();
  expect(await notebookText(b), 'FW42 the start after it cleans the notebook').toBe('- Bike: green Brompton fw42\n');
}, 300000);

it.skipIf(process.platform === 'win32')('FW44 a notebook that cannot be read while the forget runs: once it can, the next start takes the longer line that holds the memory too', async () => {
  const b = await bot('Forgettool unreadable then start', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My gate code is 70529.', '70529', 'fw44-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  const kept = '- Case 705291 is open\n- Bike: green Brompton fw44\n';
  await setNotebook(b, `70529. Gate code\n${kept}`);
  const file = notebookFile('green Brompton fw44');
  chmodSync(file, 0o000);
  try {
    const forgot = await forgetNow(b, 'Forget my gate code.', { body: { id: x.result.candidateId, version: 1 } });
    expect({ tombstoned: tombstoned(x.result.candidateId), cleaned: forgot.result?.notebookCleaned }, 'setup: forgotten, notebook not read').toEqual({ tombstoned: true, cleaned: false });
    await idleBot(b);
  } finally { chmodSync(file, 0o600); }
  await restarted();
  expect(readFileSync(file, 'utf8'), 'FW44 the next start cleans the notebook').toBe(kept);
}, 300000);

it('FW43 a forget whose commit fails leaves no mark: the memory stays, and no later start takes its line out of the notebook', async () => {
  const b = await bot('Forgettool commit fails then start', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My safe code is 7718.', 'My safe code is 7718.', 'fw43-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  const full = '- My safe code is 7718.\n- Bike: green Brompton fw43\n';
  await setNotebook(b, full);
  const change = (sql: string) => { const db = new DatabaseSync(dataFile('messages.db')); try { db.exec(`PRAGMA busy_timeout=5000; ${sql}`); } finally { db.close(); } };
  change("CREATE TRIGGER fw_forget_fails BEFORE INSERT ON memory_tombstones BEGIN SELECT RAISE(ABORT, 'fixture: forget fails'); END;");
  let forgot: { status: number; result: any };
  try { forgot = await forgetNow(b, 'Please forget my safe code.', { body: { id: x.result.candidateId, version: 1 } }); }
  finally { change('DROP TRIGGER IF EXISTS fw_forget_fails;'); }
  expect({ refused: forgot.status !== 200, tombstoned: tombstoned(x.result.candidateId) }, 'setup: nothing forgotten').toEqual({ refused: true, tombstoned: false });
  await idleBot(b);
  await restarted();
  expect({ notebook: await notebookText(b), state: stateOf(x.result.candidateId) }, 'FW43 a failed forget takes nothing').toEqual({ notebook: full, state: 'active' });
}, 300000);

// last of this server: its folder is a restored one after it
it.each(['1', 'other'])('notebook restart 6 %s', async mode => {
  const previous = fixture;
  await startServer();
  const root = dataFile('workspaces'), disk = mkdtempSync(fixture.info.dataDir + '-notes-'), aside = dataFile('aside');
  try {
    await fixture.stop();
    if (existsSync(root)) renameSync(root, join(disk, 'initial'));
    symlinkSync(disk, root, 'junction');
    mkdirSync(aside);
    await restarted();
    const b = await bot('Garden notes', { fullAccess: true, acknowledgeFullAccess: true });
    const line = 'My garden tools are beside the oak.', rest = 'The bench is green.\n';
    const x = await save(b, line, line, 'fixture-garden');
    expect(x.result?.state).toBe('active');
    await setNotebook(b, line + '\n' + rest);
    writeFileSync(dataFile('fw-away'), mode);
    const call = await forgetNow(b, 'Forget the location of my tools.', { body: { id: x.result.candidateId, version: 1 } });
    expect([call.status, tombstoned(x.result.candidateId)]).toEqual([200, true]);
    expect(call.result).toMatchObject({ forgotten: false, finished: false, notebookCleaned: false, note: expect.stringMatching(/^Not finished/) });
    expect(JSON.parse(readFileSync(dataFile('fw-away-entries'), 'utf8'))).toEqual(mode === 'other' ? ['other'] : []);
    await fixture.stop();
    mkdirSync(dataFile('while-away'));
    for (const name of readdirSync(disk)) renameSync(join(disk, name), join(dataFile('while-away'), name));
    for (const name of readdirSync(aside)) renameSync(join(aside, name), join(disk, name));
    expect(readFileSync(join(disk, b.id, 'MEMORY.md'), 'utf8')).toBe(line + '\n' + rest);
    await restarted();
    expect({ cleaned: call.result.notebookCleaned, book: await notebookText(b) }).toEqual({ cleaned: false, book: rest });
  } finally {
    await fixture.close();
    fixture = previous;
    rmSync(disk, { recursive: true, force: true });
  }
}, 300000);

it('notebook topic second pass', async () => {
  const prior = fixture;
  await startServer();
  try {
    await restarted();
    const b = await bot('Garden paths', { fullAccess: true, acknowledgeFullAccess: true });
    const first = 'The gate is behind the roses.', second = 'The shed is near the fountain.', rest = 'The pond is round.\n';
    const action = (body: object) => api('POST', '/api/memory/action', body);
    const remember = async (text: string, actionId: string) => (await action({ action: 'remember', text, actionId })).body.record.id;
    const one = await remember(first, 'fixture-gate'), two = await remember(second, 'fixture-shed');
    const forget = (id: string) => action({ action: 'forget', kind: 'record', id });
    const send = () => api('POST', '/api/bots/' + b.id + '/messages', { threadId: b.threadId, text: 'Describe the garden.' });
    await setNotebook(b, rest);
    const dir = join(dataFile('workspaces'), b.id, 'memory');
    mkdirSync(dir, { recursive: true });
    const topic = join(dir, 'paths.md'), other = join(dir, 'pond.md'), aside = dataFile('paths.md');
    writeFileSync(topic, first + '\n' + second + '\n' + rest);
    const before = results().length;
    writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ steps: [{ frame: true }, { wait: 8000 }] }));
    expect((await send()).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    expect((await forget(one)).body.pending).toContain('turn');
    expect(readFileSync(topic, 'utf8')).toBe(second + '\n' + rest);
    renameSync(topic, aside);
    // A hard link exercises the same plain-file check on Windows without symlink privileges.
    if (process.platform === 'win32') linkSync(aside, topic); else symlinkSync(aside, topic);
    writeFileSync(other, second + '\n' + rest);
    expect((await forget(two)).status).toBe(503);
    expect(await busy(b)).toBe(true);
    expect(readFileSync(other, 'utf8')).toBe(rest);
    rmSync(other);
    rmSync(topic);
    await idleBot(b);
    expect((await send()).status).toBe(409);
    const retry = async () => (await action({ action: 'forget-retry' })).body.forget;
    for (const restart of [false, true]) {
      if (restart) await restarted();
      const state = await retry();
      expect.soft(state.finished).toBe(false);
      expect.soft(state.bots).toContainEqual(expect.objectContaining({ id: b.id, part: 'editor' }));
      expect.soft((await send()).status).toBe(202);
      await idleBot(b);
    }
    renameSync(aside, topic);
    expect.soft((await retry()).bots.map((bot: Bot) => bot.id)).not.toContain(b.id);
    expect(readFileSync(topic, 'utf8')).toBe(rest);
  } finally { await fixture.close(); fixture = prior; }
}, 300000);

it.each(['end delete', 'end rename', 'restart delete', 'restart rename'])('notebook topic %s', async mode => {
  const prior = fixture;
  await startServer();
  try {
    await restarted();
    const b = await bot('Garden journal', { fullAccess: true, acknowledgeFullAccess: true });
    const line = 'The garden pond is beside the bench.', rest = 'The gate is green.\n';
    const action = (body: object) => api('POST', '/api/memory/action', body);
    const saved = await action({ action: 'remember', actionId: 'fixture-journal', text: line });
    expect(saved.status).toBe(200);
    await setNotebook(b, rest);
    const root = join(dataFile('workspaces'), b.id), dir = join(root, 'memory');
    mkdirSync(dir, { recursive: true });
    const old = join(dir, 'garden.md'), main = join(root, 'MEMORY.md');
    writeFileSync(old, line + '\n' + rest);
    const before = results().length;
    writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ steps: [{ frame: true }, { wait: 8000 }] }));
    const send = () => api('POST', '/api/bots/' + b.id + '/messages', { threadId: b.threadId, text: 'Describe the garden.' });
    expect((await send()).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    const forgot = await action({ action: 'forget', kind: 'record', id: saved.body.record.id });
    expect(forgot.body.pending).toContain('turn');
    expect(readFileSync(old, 'utf8')).toBe(rest);
    expect(await busy(b)).toBe(true);
    const state = async () => (await api('GET', '/api/memory/status')).body.forget;
    if (mode.startsWith('restart')) {
      process.kill(fixture.info.pid, 'SIGKILL');
      await restarted();
      expect((await state()).pending).toContain('turn');
    }
    const target = mode.endsWith('rename') ? join(dir, 'notes.md') : main;
    if (target === main) rmSync(old);
    else renameSync(old, target);
    writeFileSync(target, rest + line + '\n');
    await idleBot(b);
    await expect.poll(() => readFileSync(target, 'utf8'), { timeout: 15000 }).toBe(rest);
    const check = async () => {
      const current = await state();
      expect.soft(current.bots.map((bot: Bot) => bot.id)).not.toContain(b.id);
      if (mode.startsWith('restart')) expect.soft(current.finished).toBe(false);
      else expect.soft(current.pending).not.toContain('turn');
      expect.soft((await send()).status).toBe(202);
      await idleBot(b);
      expect(existsSync(old)).toBe(false);
    };
    await check();
    await restarted();
    await check();
  } finally { await fixture.close(); fixture = prior; }
}, 300000);

it.each(['read', 'read pending', 'retry', 'import', 'edit', 'restart', 'copies', 'copies blank', 'copies lines', 'copies idle', 'retry turn', 'repeat turn', 'retry moved', 'restart owed', 'later local', 'later twice', 'later reboot', 'lower uptime', 'later lower uptime', 'desktop cycle', 'equal uptime', 'higher uptime', 'no uptime', 'same session'])('notebook finish %s', async mode => {
  const prior = fixture, oldHeaders = headers;
  await startServer();
  const go = dataFile('read-now');
  try {
    const line = 'The pond is beside the yellow bench.', rest = 'The gate is green.\n';
    // The last one holds only the line.
    const other = mode === 'copies blank' ? ' \n\n' : mode === 'copies lines' ? line + '\n\nThe shed is near the fountain.' : line + ' The shed is near the fountain.';
    const copies = [other, mode === 'copies lines' ? line + '\n\n- ' + line : line].map((text, i) =>
      JSON.stringify({ id: 'garden-' + i, version: 1, state: 'active', text }));
    if (mode.startsWith('copies')) {
      const place = openSetAsidePlace(dataFile(SET_ASIDE_FILE));
      try {
        const put = place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_ASSERTION','memory_records',?,?)");
        copies.forEach((body, i) => put.run(i + 1, body));
      } finally { place.close(); }
    }
    const clock = (seconds: number | null, boot: string | null = null) =>
      writeFileSync(dataFile('fixture-uptime'), JSON.stringify({ seconds, boot }));
    const firstBoot = '11111111-2222-4333-8444-555555555555';
    // On a Windows test PC the two halves can be separated by a real Restart. Only fixture files cross the boundary.
    const cycle = mode === 'desktop cycle';
    const stage = cycle && process.platform === 'win32' && process.env.NOTEBOOK_PC_STAGE;
    const directory = process.env.NOTEBOOK_PC_DIR;
    const sample = () => row<{ cursor: number }>("SELECT cursor FROM transcript_index_state WHERE name='notebook_run:unknown'")?.cursor;
    const copy = projectUpdateCopyDir(fixture.info.dataDir);
    const copyGone = () => projectUpdateCopyPlaces(fixture.info.dataDir).every(path => !existsSync(path));
    const laterEdit = async (main: string, topic: string) => {
      for (const path of [main, topic]) writeFileSync(path, line + '\n' + rest);
      await restarted();
      for (const path of [main, topic]) expect(readFileSync(path, 'utf8')).toBe(line + '\n' + rest);
      expect(copyGone()).toBe(true);
    };
    const transfer = async (id: string, save: boolean) => {
      const fs = await import('node:fs');
      if (!directory || !/^[a-zA-Z0-9_-]+$/.test(id)) throw Error('fixture folder or bot missing');
      const from = save ? fixture.info.dataDir : directory, to = save ? directory : fixture.info.dataDir;
      mkdirSync(join(to, 'workspaces', id, 'memory'), { recursive: true });
      mkdirSync(projectUpdateCopyDir(to), { recursive: true });
      fs.copyFileSync(join(projectUpdateCopyDir(from), 'garden.txt'), join(projectUpdateCopyDir(to), 'garden.txt'));
      for (const name of ['bots.json', 'messages.db', 'messages.db-wal', join('workspaces', id, 'MEMORY.md'), join('workspaces', id, 'memory', 'pond.md')]) {
        if (name.endsWith('-wal') && !existsSync(join(from, name))) continue;
        fs.copyFileSync(join(from, name), join(to, name));
      }
    };
    if ((stage === 'open' || stage === 'power') && directory) {
      const saved = JSON.parse(readFileSync(join(directory, 'cycle.json'), 'utf8'));
      await fixture.stop();
      for (const suffix of ['-shm', '-wal']) rmSync(dataFile('messages.db' + suffix), { force: true });
      await transfer(saved.id, false);
      const main = join(dataFile('workspaces'), saved.id, 'MEMORY.md'), topic = join(dataFile('workspaces'), saved.id, 'memory', 'pond.md');
      expect(readFileSync(join(copy, 'garden.txt'), 'utf8')).toBe(rest);
      for (const path of [main, topic]) expect(readFileSync(path, 'utf8')).toBe(line + '\n' + rest);
      if (stage === 'power') writeFileSync(join(directory, 'inspection.json'), JSON.stringify({ dir: fixture.info.dataDir, id: saved.id }));
      await restarted();
      const now = sample();
      expect(now).toBeDefined();
      const held = (await api('GET', '/api/memory/status')).body.forget;
      const wait = now! < 0 || saved.before < 0 || now! >= saved.before;
      const clean = readFileSync(topic, 'utf8') === rest, mainClean = readFileSync(main, 'utf8') === rest;
      const report = { beforeMs: saved.before, nowMs: now, turn: held.pending.includes('turn'), restart: held.restartRequired, clean, mainClean, copyGone: copyGone() };
      expect([clean, mainClean, report.copyGone, held.pending.includes('rescue-copy')]).toEqual([true, true, true, false]);
      expect(held.pending.includes('turn')).toBe(wait);
      expect(held.restartRequired).toBe(wait);
      if (stage === 'power') {
        expect(wait).toBe(false);
        console.log('PC-CYCLE power', JSON.stringify(report));
        await new Promise(resolve => setTimeout(resolve, 60000));
        throw Error('Power check expired');
      }
      if (wait) {
        expect(held.finished).toBe(false);
        expect((await api('POST', '/api/memory/action', { action: 'forget-retry' })).body.forget.pending).toContain('turn');
      } else {
        await laterEdit(main, topic);
        expect((await api('GET', '/api/memory/status')).body.forget.pending).not.toContain('turn');
      }
      console.log('PC-CYCLE open', JSON.stringify({ ...report, laterEdit: wait ? 'waiting' : 'kept' }));
      return;
    }
    if (stage && (stage !== 'start' || !directory)) throw Error('fixture stage or folder missing');
    if (mode.endsWith('uptime')) clock(900);
    if (mode === 'later reboot' || mode === 'same session') clock(900, firstBoot);
    await restarted();
    const b = await bot('Garden paths', { fullAccess: true, acknowledgeFullAccess: true });
    const root = join(dataFile('workspaces'), b.id), dir = join(root, 'memory');
    const main = join(root, 'MEMORY.md'), topic = join(dir, 'pond.md');
    const action = (body: object) => api('POST', '/api/memory/action', body);
    const saveLine = async (text: string, actionId: string) => {
      const saved = await action({ action: 'remember', actionId, text });
      expect(saved.status).toBe(200);
      return saved.body.record.id;
    };
    const forget = (id: string) => action({ action: 'forget', kind: 'record', id });
    const state = async () => (await api('GET', '/api/memory/status')).body.forget;
    await setNotebook(b, rest);
    mkdirSync(dir, { recursive: true });
    writeFileSync(topic, line + '\n' + rest);
    if (mode === 'restart') {
      const { randomUUID } = await import('node:crypto');
      const staged = join(root, '.MEMORY.md.123.' + randomUUID() + '.save');
      const later = join(dir, '.pond.md.123.' + randomUUID() + '.save');
      const unrelated = join(dir, '.pond.md.save');
      writeFileSync(staged, line);
      writeFileSync(unrelated, rest);
      await restarted();
      expect.soft(existsSync(staged)).toBe(false);
      writeFileSync(later, line);
      expect((await forget(await saveLine(line, 'fixture-pond'))).status).toBe(200);
      expect.soft(existsSync(later)).toBe(false);
      expect(readFileSync(unrelated, 'utf8')).toBe(rest);
      expect(readFileSync(main, 'utf8')).toBe(rest);
      return;
    }
    const read = mode.startsWith('read'), failed = mode === 'read pending';
    const task = await api('POST', '/api/bots/' + b.id + '/tasks', { title: 'Check a note', cwd: dir });
    expect(task.status).toBe(201);
    const before = results().length;
    const steps = read ? [{ topicRead: true, dir, go }, { wait: 2500 }] : [{ frame: true }, { wait: 8000 }];
    writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ steps }));
    expect((await api('POST', '/api/bots/' + b.id + '/messages', { threadId: task.body.task.threadId, text: 'Check the notes.' })).status).toBe(202);
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    if (read) expect(results()[before]!.result).toEqual({ ready: 'ready', chosen: true });
    const id = await saveLine(line, 'fixture-pond');
    const check = (expected: string[]) => {
      const place = new DatabaseSync(dataFile(SET_ASIDE_FILE), { readOnly: true });
      try {
        expect.soft(place.prepare("SELECT body FROM set_aside WHERE tbl='memory_records' ORDER BY row_id").all().map(r => r.body)).toEqual(expected);
      } finally { place.close(); }
      for (const body of copies) {
        const mirror = row('SELECT 1 FROM transcript_index_state WHERE name GLOB ? AND instr(name,json_quote(?))', SET_ASIDE_KEY + '*', body);
        expect.soft(!!mirror).toBe(expected.includes(body));
      }
    };
    if (mode === 'copies idle') {
      await idleBot(b);
      expect((await forget(id)).status).toBe(200);
      check(copies.slice(0, 1));
      await restarted();
      check(copies.slice(0, 1));
      return;
    }
    if (mode === 'retry turn' || mode === 'repeat turn' || mode === 'retry moved' || mode === 'restart owed') {
      const retry = async () => (await action({ action: 'forget-retry' })).body.forget;
      const aside = dataFile('aside.md');
      if (mode !== 'retry moved') {
        await idleBot(b);
        failNotebook(true);
        expect((await forget(id)).status).toBe(503);
        failNotebook(false);
      } else {
        expect((await forget(id)).status).toBe(200);
        // The end of the turn cannot clean the file, and then the file is away.
        writeFileSync(topic, line + '\n' + rest);
        failNotebook(true);
        await idleBot(b);
        await expect.poll(async () => (await state()).bots.map((bot: Bot) => bot.id), { timeout: 15000 }).toContain(b.id);
        renameSync(topic, aside);
        failNotebook(false);
        expect((await retry()).finished).toBe(false);
      }
      const seen = results().length;
      writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ steps: [{ frame: true }, { wait: 8000 }] }));
      expect((await api('POST', '/api/bots/' + b.id + '/messages', { threadId: task.body.task.threadId, text: 'Look again.' })).status).toBe(202);
      await expect.poll(() => results().length, { timeout: 60000 }).toBe(seen + 1);
      if (mode === 'restart owed') {
        // This fixture worker keeps the bytes it read in the second turn across the server's death.
        const { spawn } = await import('node:child_process');
        const { once } = await import('node:events');
        const writer = spawn(process.execPath, ['-e', `
          const fs = require('node:fs'), text = fs.readFileSync('pond.md');
          process.stdin.once('data', () => { fs.writeFileSync('pond.md', text); process.stdout.write('done'); });
          process.stdout.write('ready');
        `], { cwd: dir, env: {}, stdio: 'pipe' });
        try {
          expect(String((await once(writer.stdout, 'data'))[0])).toBe('ready');
          expect(readFileSync(topic, 'utf8')).toContain(line);
          expect(await busy(b)).toBe(true);
          process.kill(fixture.info.pid, 'SIGKILL');
          await expect.poll(() => fixture.child.signalCode !== null || fixture.child.exitCode !== null, { timeout: 15000 }).toBe(true);
          await restarted();
          expect(await state()).toMatchObject({ finished: false, pending: expect.arrayContaining(['turn']) });
          await expect.poll(() => readFileSync(topic, 'utf8'), { timeout: 15000 }).toBe(rest);
          const wrote = once(writer.stdout, 'data');
          writer.stdin.end('go');
          expect(String((await wrote)[0])).toBe('done');
          await expect.poll(() => readFileSync(topic, 'utf8'), { timeout: 15000 }).toBe(rest);
          await restarted();
          expect((await state()).pending).toContain('turn');
        } finally {
          if (writer.exitCode === null && writer.signalCode === null) writer.kill();
        }
        return;
      }
      if (mode === 'retry moved') renameSync(aside, topic);
      const owed = mode === 'repeat turn' ? (await forget(id)).body : await retry();
      expect(await busy(b)).toBe(true);
      expect.soft(owed).toMatchObject({ finished: false, pending: expect.arrayContaining(['turn']) });
      if (mode === 'retry moved') {
        writeFileSync(dataFile('memremove-order.json'), JSON.stringify({ steps: [{ frame: true }], reply: 'Garden answer.' }));
        const queued = await api('POST', '/api/bots/' + b.id + '/messages', {
          threadId: task.body.task.threadId, text: 'Describe the garden.', sendId: 'garden-followup-01',
        });
        expect(queued.status).toBe(202);
        expect(queued.body).toMatchObject({ ok: true, queued: true });
      }
      writeFileSync(topic, line + '\n' + rest);
      await idleBot(b);
      await expect.poll(() => readFileSync(topic, 'utf8'), { timeout: 15000 }).toBe(rest);
      await expect.poll(async () => (await state()).pending, { timeout: 15000 }).not.toContain('turn');
      if (mode === 'retry moved') {
        await expect.poll(async () => {
          const thread = await api('GET', '/api/threads/' + task.body.task.threadId + '/messages?limit=100');
          return thread.body.messages.filter((m: { text: string }) => m.text === 'Garden answer.').length;
        }, { timeout: 30000 }).toBe(1);
      }
      return;
    }
    if (cycle || mode.startsWith('later ') && mode !== 'later local' || mode.endsWith('uptime') || mode === 'same session') {
      const later = mode.startsWith('later ');
      if (cycle) {
        writeFileSync(main, line + '\n' + rest);
        mkdirSync(copy, { recursive: true });
        writeFileSync(join(copy, 'garden.txt'), rest);
        writeFileSync(dataFile('cycle-lock'), '1');
      }
      if (!later) {
        const answer = (await forget(id)).body;
        expect(answer.pending).toContain('turn');
        if (cycle) {
          expect(answer.pending).toContain('rescue-copy');
          expect(readFileSync(main, 'utf8')).toBe(rest);
          expect(readFileSync(topic, 'utf8')).toBe(rest);
          writeFileSync(main, line + '\n' + rest);
        }
        writeFileSync(topic, line + '\n' + rest);
      }
      expect(await busy(b)).toBe(true);
      process.kill(fixture.info.pid, 'SIGKILL');
      await expect.poll(() => fixture.child.signalCode !== null || fixture.child.exitCode !== null, { timeout: 15000 }).toBe(true);
      if (cycle) {
        rmSync(dataFile('cycle-lock'));
        expect(readFileSync(join(copy, 'garden.txt'), 'utf8')).toBe(rest);
        for (const path of [main, topic]) expect(readFileSync(path, 'utf8')).toBe(line + '\n' + rest);
      }
      if (stage === 'start' && directory) {
        const before = sample();
        expect(before).toBeDefined();
        mkdirSync(directory);
        await transfer(b.id, true);
        writeFileSync(join(directory, 'cycle.json'), JSON.stringify({ before, id: b.id }));
        console.log('PC-CYCLE start', JSON.stringify({ beforeMs: before, turn: true, stopped: true, main: true, topic: true, project: true }));
        return;
      }
      if (mode === 'later lower uptime') {
        await restarted();
        expect(row('SELECT name FROM transcript_index_state WHERE name=?', 'notebook_writer:' + b.id)).toBeDefined();
      }
      if (mode === 'later reboot') clock(950, '22222222-3333-4444-8555-666666666666');
      if (mode === 'same session') clock(20, firstBoot);
      if (mode.endsWith('uptime')) clock(mode === 'no uptime' ? null : mode === 'equal uptime' ? 900 : mode === 'higher uptime' ? 1500 : 20);
      await restarted();
      if (later) {
        await restarted();
        expect((await forget(id)).status).toBe(200);
      }
      expect(readFileSync(topic, 'utf8')).toBe(rest);
      if (cycle) {
        expect(readFileSync(main, 'utf8')).toBe(rest);
        expect(copyGone()).toBe(true);
      }
      const pending = mode !== 'later reboot' && !mode.endsWith('lower uptime');
      const current = await state();
      expect(current.pending.includes('turn')).toBe(pending);
      if (pending) {
        expect(current.finished).toBe(false);
        expect(current.restartRequired).toBe(true);
        expect((await action({ action: 'forget-retry' })).body.forget.pending).toContain('turn');
      } else {
        expect(current.restartRequired).not.toBe(true);
        writeFileSync(topic, line + '\n' + rest);
        await restarted();
        expect(readFileSync(topic, 'utf8')).toBe(line + '\n' + rest);
      }
      return;
    }
    if (mode === 'later local') {
      expect(await busy(b)).toBe(true);
      process.kill(fixture.info.pid, 'SIGKILL');
      await restarted();
      const answer = await forget(id);
      expect(answer.status).toBe(200);
      expect.soft(answer.body.pending).toContain('turn');
      expect(readFileSync(topic, 'utf8')).toBe(rest);
      writeFileSync(topic, line + '\n' + rest);
      const retry = await action({ action: 'forget-retry' });
      expect.soft(retry.body.forget).toMatchObject({ finished: false, pending: expect.arrayContaining(['turn']) });
      expect.soft((await api('GET', '/api/bots/' + b.id + '/memory/topics/pond.md')).body.text).toBe(rest);
      await restarted();
      await expect.poll(() => readFileSync(topic, 'utf8'), { timeout: 15000 }).toBe(rest);
      expect((await state()).finished).toBe(false);
      return;
    }
    if (failed) failNotebook(true);
    const answer = await forget(id);
    expect(answer.status).toBe(failed ? 503 : 200);
    expect(await state()).toMatchObject({ finished: false, pending: expect.arrayContaining(['turn']) });
    expect(await busy(b)).toBe(true);
    if (read) {
      const shown = await api('GET', '/api/bots/' + b.id + '/memory/topics/pond.md');
      expect(shown.body.text).toBe(rest);
      writeFileSync(go, '1');
      await expect.poll(() => results().length, { timeout: 6000, interval: 25 }).toBe(before + 2);
      expect(results()[before + 1]!.result).toEqual({ code: 0, body: failed ? line + '\n' + rest : rest });
      expect(await busy(b)).toBe(true);
      if (failed) failNotebook(false);
      await idleBot(b);
      expect(readFileSync(topic, 'utf8')).toBe(rest);
      expect((await state()).bots.map((bot: Bot) => bot.id)).not.toContain(b.id);
      return;
    }
    expect(readFileSync(topic, 'utf8')).toBe(rest);
    if (mode.startsWith('copies')) {
      expect((await forget(await saveLine('active', 'fixture-state'))).status).toBe(200);
      expect(await busy(b)).toBe(true);
      check(copies.slice(0, 1));
      // Set aside again while the turn runs: the end of the turn takes it.
      const place = openSetAsidePlace(dataFile(SET_ASIDE_FILE));
      try { place.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('INVALID_MEMORY_ASSERTION','memory_records',2,?)").run(copies[1]!); } finally { place.close(); }
      await idleBot(b);
      check(copies.slice(0, 1));
      await restarted();
      check(copies.slice(0, 1));
    } else if (mode === 'retry') {
      writeFileSync(topic, line + '\n' + rest);
      failNotebook(true);
      await idleBot(b);
      expect((await state()).bots.map((bot: Bot) => bot.id)).toContain(b.id);
      const aside = dataFile('aside.md');
      renameSync(topic, aside);
      failNotebook(false);
      const retry = async () => (await action({ action: 'forget-retry' })).body.forget;
      const owed = await retry();
      expect.soft(owed.finished).toBe(false);
      expect.soft(owed.bots.map((bot: Bot) => bot.id)).toContain(b.id);
      renameSync(aside, topic);
      await retry();
      expect(readFileSync(topic, 'utf8')).toBe(rest);
    } else if (mode === 'import') {
      writeFileSync(topic, '(' + line + ')\n');
      const preview = await action({ action: 'import-preview', selections: [{ kind: 'bot', botId: b.id, topic: 'pond.md' }] });
      expect(preview.status).toBe(200);
      expect((await action({ action: 'import-commit', previewId: preview.body.previewId, track: true })).status).toBe(200);
      expect(await busy(b)).toBe(true);
      await idleBot(b);
      expect(readFileSync(topic, 'utf8').trim()).toBe('');
      expect(row("SELECT 1 FROM memory_records WHERE id LIKE 'legacy:%' AND state='active' AND instr(text,?)", line)).toBeUndefined();
    } else {
      const second = 'The shed is near the fountain.';
      const next = await saveLine(second, 'fixture-shed');
      await setNotebook(b, line + ' ' + second + '\n' + rest);
      expect((await forget(next)).status).toBe(200);
      expect(await busy(b)).toBe(true);
      expect(readFileSync(main, 'utf8')).toBe(line + '\n' + rest);
      await idleBot(b);
      expect(readFileSync(main, 'utf8')).toBe(line + '\n' + rest);
    }
  } finally {
    writeFileSync(go, '1');
    failNotebook(false);
    await fixture.close();
    fixture = prior;
    headers = oldHeaders;
  }
}, 300000);

it('FW46 a finished forget of a number, then an older backup restored: its longer line stays out, and a line that differs from it only by its number stays', async () => {
  const b = await bot('Forgettool then restore', { fullAccess: true, acknowledgeFullAccess: true });
  const x = await save(b, 'My gate code is 60418.', '60418', 'fw46-x');
  expect(x.result?.state, 'setup: active').toBe('active');
  const rest = '93752. Gate code\n- Bike: green Brompton fw46\n', backup = `${fixture.info.dataDir}-fw46.zip`;
  await setNotebook(b, `60418. Gate code\n${rest}`);
  await idleBot(b);
  const file = notebookFile('green Brompton fw46');
  const recovery = (...args: string[]) => {
    const ran = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/installation-recovery.ts', import.meta.url)), args[0]!, '--data-dir', fixture.info.dataDir, ...args.slice(1)], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' }, timeout: 120000 });
    expect(ran.status, `setup ${args[0]}: ${ran.stderr.slice(0, 800)}`).toBe(0);
    return JSON.parse(ran.stdout);
  };
  await fixture.stop();
  try {
    const { sha256 } = recovery('backup', '--output', backup);
    await restarted();
    const forgot = await forgetNow(b, 'Forget my gate code.', { body: { id: x.result.candidateId, version: 1 } });
    expect(forgot.result, 'setup: record removed').toMatchObject({ stored: true, done: false, forgotten: false });
    await idleBot(b);
    expect(await notebookText(b), 'setup: the live notebook').toBe(rest);
    // what keeps the longer line out of a restore
    expect(row('SELECT name FROM transcript_index_state WHERE name=?', `forgotten_requester_1026:${JSON.stringify(['line', ...forgottenLineKeys('60418. Gate code'), b.id, 'longer'])}`), 'FW46 the longer line is saved').toBeTruthy();
    await fixture.stop();
    recovery('restore', '--archive', backup, '--sha256', sha256);
    expect(readFileSync(file, 'utf8'), 'FW46 the restored notebook').toBe(rest);
  } finally { rmSync(backup, { force: true }); }
}, 300000);

describe('P04b words Forget', () => {
  beforeAll(async () => {
    const previous = fixture, previousHeaders = headers;
    await startServer('0.147.0', true);
    return async () => {
      await fixture.close();
      fixture = previous;
      headers = previousHeaders;
    };
  }, 90_000);

  it.each([
    { pin: 'ROLLBACK', fault: 'rollback', dropPlace: false, erased: false, error: 'words transaction rollback' },
    { pin: 'PLACE', fault: 'rollback', dropPlace: true, erased: true, error: 'words transaction rollback' },
    { pin: 'LANDED', fault: 'commit', dropPlace: false, erased: true, error: 'words COMMIT landed' },
  ])('W-P04B-WORDS-$pin: the copy follows the request’s durable writers', async ({ fault, dropPlace, erased, error }) => {
    const b = await bot('Words fault', { fullAccess: true, acknowledgeFullAccess: true });
    const words = 'Briar meadow';
    const copy = dataFile('backups/projects-before-1.0.26');
    const file = join(copy, 'project-updates.json');
    mkdirSync(copy, { recursive: true, mode: 0o700 });
    writeFileSync(file, '{}\n');
    const place = dataFile('memory-set-aside.db');
    if (dropPlace) {
      const db = new DatabaseSync(place);
      try {
        db.exec('CREATE TABLE IF NOT EXISTS set_aside(id INTEGER PRIMARY KEY, code TEXT, tbl TEXT, row_id INTEGER, body TEXT)');
        db.prepare("INSERT INTO set_aside(code,tbl,row_id,body) VALUES('fixture','memory_records',9101,?)").run(JSON.stringify({ id: 'fixture-set-aside', text: words }));
      } finally { db.close(); }
    }
    const marker = dataFile('p04-words-fault');
    writeFileSync(marker, fault);
    try {
      const result = await ordered(b, 'Apply my memory request.', '/api/internal/memory/forget', { words: [words] }, 'soft');
      expect({ status: result?.status, error: result?.result?.error, armed: existsSync(marker) }).toEqual({
        status: 500, error: expect.stringContaining(error), armed: false,
      });
      if (dropPlace) {
        const db = new DatabaseSync(place, { readOnly: true });
        try { expect(db.prepare('SELECT 1 FROM set_aside WHERE row_id=9101').get()).toBeUndefined(); } finally { db.close(); }
      }
      expect(existsSync(file) ? readFileSync(file, 'utf8') : null, 'copy bytes follow the words transaction and independent place commit')
        .toBe(erased ? null : '{}\n');
    } finally { rmSync(marker, { force: true }); }
  }, 120_000);
});

describe('Record quotations', () => {
  beforeAll(async () => {
    await fixture.close();
    await startServer();
  }, 120_000);

  it.each([true, false])('escaped break before a record quotation keeps the other fact, JSON %s', async structured => {
    const b = await bot('Garden notebook');
    const action = (body: object) => api('POST', '/api/memory/action', body);
    const text = structured ? 'The pond is beside the yellow bench.' : 'The path is by the stone wall.';
    const saved = await action({ action: 'remember', actionId: 'pond-quote-' + structured, text });
    expect(saved.status).toBe(200);
    const keep = (structured ? '{"text":"' : '') + 'The gate is green.\\n';
    const suffix = structured ? '"}\n' : '\n';
    await setNotebook(b, keep + text + suffix);
    expect((await action({ action: 'forget', kind: 'record', id: saved.body.record.id })).status).toBe(structured ? 200 : 503);
    expect(await notebookText(b)).toBe(keep + (structured ? '' : text) + suffix);
  });
});
