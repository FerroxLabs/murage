// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memcore: the bot's memory tools on the 1.0.25 core, through the shipped HTTP tool route of a started server (server/index.ts
// requiredKind "memory" -> memory/http-authority.ts -> memory/routes.ts memoryAgentRoute -> memcore/door.ts), with the turn's own memory
// credential. The switch MURAGE_MEMCORE=1 is on for this server. Each owner line runs one turn; the engine makes the calls the plan file
// lists and writes down what the route answered. Owners: this witness, server/memcore/door.ts and the hook in routes.ts = q1025-memcore.
// No command text is executed.
import { ownedByRow, sqlitePagePlaces } from './testing/sqlite-page-places.ts';
import { ensureIntegrityPassTable } from './memory/integrity-state.ts';
import { saveNote } from './memcore/note-store.ts';
import { deleteOwed, FORGET_OWED, FORGET_OWED_KEY, FORGET_VACUUM, FORGOTTEN_PHRASE_KEY, forgetRows, phraseDigest, putOwed } from './memory/forgotten-phrases.ts';
import { writeWhole } from "./testing/whole-file.ts";
// H100 (q1026-stepback25): the Forget list and call rows are rows of transcript_index_state; a raw connection reads them through the same
// plain sub-select as the server (forgetRows), and a fault is planted on main.transcript_index_state, which the server writes.
const OWED_LOG = `${FORGET_OWED_KEY}["",`; // a log row: bot_id ''
const isOwedLog = (row: 'NEW' | 'OLD') => `substr(${row}.name,1,${OWED_LOG.length})='${OWED_LOG}'`;
/** An upgraded folder owes its one forget VACUUM: its mark (root-set-compaction.ts markForgetVacuumDone, a transcript_index_state row) is gone. */
const DROP_VACUUM_MARK = `DELETE FROM transcript_index_state WHERE name='${FORGET_VACUUM}'`;
const isPhrase = (row: 'NEW' | 'OLD') => `substr(${row}.name,1,${FORGOTTEN_PHRASE_KEY.length})='${FORGOTTEN_PHRASE_KEY}'`;
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, test, vi, type TestContext } from 'vitest';
import { launchVerificationServer, type VerificationServer } from '../scripts/control-murage.ts';
import { raiseLevel } from './testing/raise-level.ts';
import { DatabaseSync } from './testing/sqlite-metered.ts';
import { forgottenForEngine } from './forget-refs.ts';
import { unmatchedClaims } from '../shared/chat-engine-notes.ts';
import { installationRecoveryCommand } from './installation-recovery-command.ts';
import { foldedView } from './memory/forget-match.ts';
import { LOCK_AFTER_COMMIT_SOURCE, armLockAfterCommit, lockAfterCommitLog } from './testing/lock-after-commit.ts';
import { ownerTextOf } from './transcript-page.ts';

// The verification launcher uses millisecond and PID-based append paths. Give each fixture boot its own receipt.
vi.mock('node:path', async original => {
  const path = await original<typeof import('node:path')>();
  let boot = 0;
  return {
    ...path,
    join(...parts: string[]) {
      const [directory, file] = parts;
      if (parts.length === 2 && directory && file && path.basename(directory) === 'murage-verification-evidence'
        && /^server-\d+-\d+\.log$/.test(file)) {
        return path.join(directory, `boot-${++boot}-${file}`);
      }
      return path.join(...parts);
    },
  };
});

// Serial rows share a plan, credentials and recovery history. Independent histories own separate servers.
const remainingBots: string[] = [], refusedDeletes: string[] = [];
let firstBoot: Promise<void> | undefined;
const bootReceipts: string[] = [];
afterAll(() => {
  if (bootReceipts.some(path => !basename(path).startsWith('boot-'))) throw Error('A fixture boot did not use its own receipt');
  if (new Set(bootReceipts).size !== bootReceipts.length) throw Error('A fixture boot reused a receipt');
});
let compileCache: string | undefined;
afterAll(() => { if (compileCache) rmSync(compileCache, { recursive: true, force: true }); });
// Start the longer histories first so they do not wait behind the recovery cases.
for (const [slot, group] of (['Tools', 'Threads', 'Turns', 'Forget', 'Switch', 'StepBack', 'HeldRecovery', 'SwitchRecovery', 'Recovery'] as const).entries()) {
  let launch: () => Promise<void>;
  let fixture: VerificationServer;
  const switchRecovery = group === 'SwitchRecovery';
  describe.concurrent(switchRecovery ? 'Switch' : group, () => {
  beforeAll(async () => {
    const ready = firstBoot ? firstBoot.then(launch) : launch();
    firstBoot ??= ready.catch(() => {});
    await ready;
    bootReceipts.push(fixture.info.logPath);
  }, 120000);
  const restartFixture = async () => {
    try { await fixture.restart(); } finally { bootReceipts.push(fixture.info.logPath); }
  };
  const restartLog = (error: unknown) => {
    // The first line names the log; the fixture adds the log's last lines below it.
    expect(String(error).split('\n')[0]!.endsWith('see ' + fixture.info.logPath), 'the restart error names this fixture boot').toBe(true);
    return readFileSync(fixture.info.logPath, 'utf8');
  };

const it = test.sequential;
let expect: TestContext['expect'];
let testFinished: TestContext['onTestFinished'];
let headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, 'content-type': 'application/json', connection: 'close' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch((cause: unknown) => {
    throw new Error(`${method} ${path} to fixture process ${fixture.child.pid}`, { cause });
  });
  return { status: response.status, body: await response.json() as any };
}
type Call = { status: number; result: any };
type TurnResult = { calls: Call[]; error?: string; prompt?: string; sendId?: string; resumed?: boolean };
let lastResults: { stamp: string; rows: TurnResult[] } | undefined;
function results(): TurnResult[] {
  const path = join(fixture.info.dataDir, 'memcore-door-results.jsonl');
  const file = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file) { lastResults = undefined; return []; }
  const stamp = `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
  if (lastResults?.stamp !== stamp) {
    lastResults = { stamp, rows: readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) };
  }
  return lastResults.rows;
}
/** Every byte of the core's file and its log, as the server left them. */
const coreBytes = () => ['memcore.db', 'memcore.db-wal'].map(name => join(fixture.info.dataDir, name))
  .filter(file => existsSync(file)).map(file => readFileSync(file).toString('latin1')).join('\n');

launch = async () => {
  compileCache ??= mkdtempSync(join(tmpdir(), 'memcore-door-compile-'));
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `void (async () => {
    const env = turn.integrations?.memory?.env;
    const plan = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memcore-door-plan.json'), 'utf8'));
    const beforeTools = plan.find(step => step.beforeTools)?.beforeTools;
    if (beforeTools) {
      const gate = savePath.join(process.env.MURAGE_DATA_DIR, beforeTools);
      saveFs.writeFileSync(gate + '.waiting', '1');
      while (saveFs.existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 20));
    }
    // r14: a turn with memory not active has no mount; only a plan that calls the mount needs one (W-FORGET-RACE-ROOM-OFF says nothing to memory)
    if (!env && plan.some(step => step.route || step.mount || step.mail)) throw Error('fixture memory mount missing');
    const calls = [];
    for (const step of plan) { if (step.beforeTools || step.say || step.hold || step.then || step.holdAfter || step.image) continue; if (step.mount) { calls.push({ status: 0, result: { memcore: env.MURAGE_MEMCORE ?? null, forget: env.MURAGE_MEMORY_FORGET ?? null, proxy: (turn.integrations.memory.args ?? []).some(arg => String(arg).includes('memory-proxy')) } }); continue; } if (step.mail) { const mailed = await fetch(new URL('/api/internal/email/' + step.mail, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', turn.integrations?.agents?.env ?? {})}, body: JSON.stringify(step.body) }); calls.push({ status: mailed.status, result: await mailed.json().catch(() => null) }); continue; } if (step.agents) { const asked = await fetch(new URL(step.agents, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', turn.integrations?.agents?.env ?? {})}, body: JSON.stringify(step.body) }); calls.push({ status: asked.status, result: await asked.json().catch(() => null) }); continue; }
      const response = await fetch(new URL(step.route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(step.body) });
      calls.push({ status: response.status, result: await response.json().catch(() => null) });
    }
    saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memcore-door-results.jsonl'), JSON.stringify({calls, sendId: globalThis.doorProbeIds.get(turn.ownerMessageId), prompt: String(turn.text ?? ''), resumed: !turn.sessionReset && typeof turn.resumeCursor === 'string'}) + '\\n');
    // a plan step { image: <base64> } is a picture the engine made in this turn (the server saves it and puts it on the turn's reply as an attachment)
    { const image = plan.find(step => step.image); if (image) emit({type:'item.completed',itemType:'assistant_image',origin:'engine',data:image.image,threadId:turn.threadId,turnId}); }
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:plan.find(step => step.say)?.say ?? 'done',threadId:turn.threadId,turnId});
    // a plan step { hold: <file> } keeps the turn open after its reply is written, until the row creates that file (the reply's final patch comes after)
    { const hold = plan.find(step => step.hold); if (hold) while (!saveFs.existsSync(savePath.join(process.env.MURAGE_DATA_DIR, hold.hold))) await new Promise(resolve => setTimeout(resolve, 50)); }
    // a plan step { then: <text> } is a second reply piece of the same turn, said after the hold; r16: { holdAfter: <file> } then keeps the turn open until the row creates that file
    // r38: a turn interrupted during the hold says nothing more (this engine proves its close with FAKE_LATE_STOP_PROOF; S4-SETTINGS)
    { const then = plan.find(step => step.then); if (then && !entry.interrupted) emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:then.then,threadId:turn.threadId,turnId}); const after = plan.find(step => step.holdAfter); if (after) while (!saveFs.existsSync(savePath.join(process.env.MURAGE_DATA_DIR, after.holdAfter))) await new Promise(resolve => setTimeout(resolve, 50)); }
    // r52 (MAIN-RULING :14626, S4-SETTINGS-NOPROOF/S6-STEER-OPEN): a held turn that was stopped wakes after the next turn of its chat took
    // the slot, so it drops only its own entry (by thread it dropped the next turn's, which then never answered: W-NEXT-AFTER-HOLD)
    if (active.get(turn.threadId) === entry) active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'memcore-door-results.jsonl'),JSON.stringify({calls:[],sendId:globalThis.doorProbeIds.get(turn.ownerMessageId),error:String(error)}) + '\\n'); }); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { portRange: { from: 19_600 + slot * 256, span: 200 }, instrumentationSource: `
    // (registered first: the fixtures below already load these modules)
    // C3-WAIT: while the data folder holds integrity-hold, the start's own check of earlier memory makes no step (it stays unfinished, as on a
    // long history), and each time the timer asks for the owed rewrite is one more line of owed-asks. With quit-begun there, Quit begins at that ask.
    // While it holds backup-held, a started backup waits as for a full log; while it holds close-held, the writers' close stays at its first step.
    { const fs = await import('node:fs'), path = await import('node:path');
    (await import('node:module')).registerHooks({load(url, context, next) {
      const result = next(url, context), swap = (anchor, add) => {
        if (String(result.source).split(anchor).length !== 2) throw Error('C3-WAIT fixture anchor changed');
        return {...result, source: String(result.source).replace(anchor, anchor + add)};
      };
      // The recall reader attaches messages.db. Check the real handles at swap even on systems that unlink open files.
      if (url.endsWith('/memory/index-reader.ts')) return swap('function attachAuthority(db: DatabaseSync): boolean {', ' globalThis.doorReaders.push(new WeakRef(db)); globalThis.doorLateReset = () => { unblockMemoryIndexReader(); return ownerIndexHandle() !== null; };');
      if (url.endsWith('/email/restore-job-effects.ts')) return swap('install(j) {', ' globalThis.doorAtInstall();');
      if (url.endsWith('/memory/integrity-pass.ts')) return swap('let row = readIntegrityPass(db), slices = 0;', " if (globalThis.doorHas('integrity-hold')) return { more: true, row, slices };");
      if (url.endsWith('/server/workspace.ts')) return swap('if (process.platform === "win32") release();',
        " if (name === 'MEMORY.md' && globalThis.doorHas('c3-notebook-readonly')) throw Object.assign(Error('fixture notebook write denied'), {code:'EACCES'});");
      if (url.endsWith('/memory/rescue-copies.ts')) {
        const listing = 'readdirSync(dataDir, { withFileTypes: true })', source = String(result.source);
        if (source.split(listing).length !== 2) throw Error('rescue list fixture anchor changed');
        return {...result, source: source.replace(listing, 'globalThis.doorRescueList(() => ' + listing + ')')};
      }
      // Inside the worker, after opening its connection and taking the writer hold.
      if (url.endsWith('/memory/root-set-compaction.ts')) return swap('if (workerData.forget) db.exec("PRAGMA temp_store=FILE");', \`
        if (workerData.forget) {
          const at = name => require("node:path").join(require("node:path").dirname(workerData.file), name);
          if (fs.existsSync(at("wait-by-id"))) {
            fs.renameSync(at("wait-by-id"), at("rewrite-ready"));
            const sleep = new Int32Array(new SharedArrayBuffer(4));
            while (fs.existsSync(at("rewrite-ready"))) Atomics.wait(sleep, 0, 0, 5);
          }
        }\`);
      if (url.endsWith('/memory/forget-one.ts')) { // the S6 forget gate goes in here too: a hook registered after the fixtures never sees this module load
        const gate = 'const stopped = new Set<string>(), done = new Set<string>();', got = swap('function runOwedRewrite(): void {', " globalThis.doorOwedAsk();");
        if (got.source.split(gate).length !== 2) throw Error('forget gate fixture anchor changed');
        return {...got, source: got.source.replace(gate, 'await globalThis.doorForgetGate(); ' + gate)};
      }
      if (url.endsWith('/memory/forget-stamp.ts')) {
        const anchor = 'await forgetWritesSettled();', source = String(result.source);
        if (source.split(anchor).length !== 2) throw Error('Forget wait fixture anchor changed');
        return {...result, source: source.replace(anchor, 'const writesSettled = forgetWritesSettled(); globalThis.doorForgetWaiting(); await writesSettled;')};
      }
      if (url.endsWith('/server/backup-run.ts')) return swap('const tryLaunch = () => {', " if (!run.ended && globalThis.doorHas('backup-held')) { setTimeout(tryLaunch, 200).unref(); return; }");
      if (url.endsWith('/server/index.ts')) return swap('await joinKeepAllRepair(keepAllRepair);', " globalThis.doorCloseBegun(); while (globalThis.doorHas('close-held')) await new Promise(resolve => setTimeout(resolve, 50));");
      if (url.endsWith('/server/quit-latch.ts')) return swap('let quitting = false;', " globalThis.doorBeginQuit = () => beginServerQuit();");
      return result;
    }});
    process.env.MURAGE_BACKUP_CONTROL_DIR = process.env.MURAGE_DATA_DIR + '-backup-control'; process.env.MURAGE_BACKUP_AGE = process.execPath;
    globalThis.doorReaders = [];
    globalThis.doorAtInstall = () => fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'readers-at-install'), JSON.stringify({
      seen: globalThis.doorReaders.length, open: globalThis.doorReaders.filter(ref => ref.deref()?.isOpen).length,
      reopened: globalThis.doorLateReset?.(),
    }));
    globalThis.doorCloseBegun = () => fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'close-begun'), '1');
    globalThis.doorHas = name => fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, name));
    globalThis.doorRescueList = list => {
      if (globalThis.doorHas('rescue-unlistable')) throw Object.assign(Error('fixture rescue enumeration denied'), {code:'EACCES'});
      return list();
    };
    globalThis.doorByIdArrived = () => fs.renameSync(path.join(process.env.MURAGE_DATA_DIR, 'rewrite-ready'), path.join(process.env.MURAGE_DATA_DIR, 'by-id-arrived'));
    globalThis.doorForgetWaiting = () => {
      if (globalThis.doorHas('c3-scrub-waiting')) fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'c3-scrub-waiting'), '1');
    };
    globalThis.doorOwedAsk = () => { fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'owed-asks'), '1\\n'); if (globalThis.doorHas('quit-begun')) globalThis.doorBeginQuit(); }; }
    // the cutover switch, set in the server process before it serves (the launcher hands a fixed environment to its child)
    // (r23: off at a start after a row writes memcore-switch-off in the data folder, W5-LATE-CRASH-OFF)
    process.env.MURAGE_MEMCORE = (await import('node:fs')).existsSync((await import('node:path')).join(process.env.MURAGE_DATA_DIR, 'memcore-switch-off')) ? '' : '1'; ${LOCK_AFTER_COMMIT_SOURCE} ${FENCE_WATCH_FIXTURE} ${MAIL_FIXTURE} ${FLUX_FIXTURE} ${LOSS_FIXTURE} ${START_FIXTURE}
    const fs = await import('node:fs'); const path = await import('node:path');
    // C3-DISK constrains only the space reported by the filesystem. Writes and recovery use the real files.
    { const stat = fs.statfsSync, floor = path.join(process.env.MURAGE_DATA_DIR, 'disk-floor');
      fs.default.statfsSync = (dir, ...args) => {
        const space = stat(dir, ...args);
        const same = process.platform === 'win32' ? String(dir).toLowerCase() === String(process.env.MURAGE_DATA_DIR).toLowerCase() : dir === process.env.MURAGE_DATA_DIR; // the server holds this folder in lower case on Windows
        return same && fs.existsSync(floor) ? { ...space, bavail: 0 } : space;
      };
      (await import('node:module')).syncBuiltinESMExports(); }
    // r45 (QUESTION :15037): while the data folder holds clock-ahead, the server's clock runs that many ms ahead; removing it sets the clock
    // back (W-FORGET-CLOCK-BACK). No file: the real clock.
    { const realNow = Date.now.bind(Date), ahead = path.join(process.env.MURAGE_DATA_DIR, 'clock-ahead'); let skew = 0;
      setInterval(() => { try { skew = fs.existsSync(ahead) ? Number(fs.readFileSync(ahead, 'utf8')) || 0 : 0; } catch { skew = 0; } }, 20).unref();
      Date.now = () => realNow() + skew; }
    // (IF NOT EXISTS / OR IGNORE: W7B-RESTART starts this server a second time on the same data folder, where the table and the note are already there)
    // The core's file as a build before the call-time column made it (the notes table of f18bb70643, one note in it), put there before the
    // server opens it. Every row of this file then runs on a file that got the column at the open (memcore/index.ts constructor); GUARD-OLD-FILE reads what that left.
    // (q1026-memint r52, DESIGN-MEMINT-SWITCHOFF-1026 G1) planted only at a switch-on start: a switch-off start after a step back has no core file
    if (process.env.MURAGE_MEMCORE === '1') { const planted = await import('node:sqlite'); const dir = process.env.MURAGE_DATA_DIR; fs.mkdirSync(dir, { recursive: true });
      const old = new planted.DatabaseSync(path.join(dir, 'memcore.db'));
      old.exec("CREATE TABLE IF NOT EXISTS notes(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,bot TEXT NOT NULL,place TEXT NOT NULL,text TEXT NOT NULL,at INTEGER NOT NULL,pinned INTEGER NOT NULL DEFAULT 1,archived INTEGER NOT NULL DEFAULT 0,replaces TEXT,kind TEXT NOT NULL DEFAULT 'note',record TEXT,idem TEXT)");
      old.exec("INSERT OR IGNORE INTO notes(id,bot,place,text,at) VALUES('n_0ldf11e00001','door-old-bot','bot:door-old-bot','The fixture keeps gamboge thimbles.',1)"); old.close(); }
    const {enableCompileCache, flushCompileCache, registerHooks} = await import('node:module');
    enableCompileCache(${JSON.stringify(compileCache)});
    globalThis.doorFlushCompileCache = flushCompileCache;
    globalThis.doorProbeIds = new Map();
    globalThis.doorProbeDispatch = (threadId, message) => {
      if (message.sendId?.startsWith('door-probe-send-')) {
        globalThis.doorProbeIds.set(message.id, message.sendId);
        fs.appendFileSync(path.join(process.env.MURAGE_DATA_DIR, 'memcore-door-probes.jsonl'), JSON.stringify([threadId, message.sendId]) + '\\n');
      }
    };
    registerHooks({load(url, context, next) {
      if (!url.split('?')[0].endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts'; const saveRefused = new Set();\\n" + fs.readFileSync(new URL(url.split('?')[0]),'utf8'); if (source.split("watchAsk(turn.threadId, turnId);\\n            if (sessionGate && !existsSync(sessionGate)) {").length !== 2) throw Error('fake engine gate anchor changed'); if (source.split("turn.attemptSettled?.(attempt);").length !== 2) throw Error('fake engine launch anchor changed'); source = source.replace("turn.attemptSettled?.(attempt);", "if (input.environment.FAKE_LATE_OPEN_LAUNCH !== '1') turn.attemptSettled?.(attempt);"); { const second = "              beforeHandback(() => {\\n                fencedSubmit(turn, () => {\\n                  if (dump)"; if (source.split(second).length !== 2) throw Error('fake engine prompt fence anchor changed'); source = source.replace(second, "              (input.environment.FAKE_LATE_NO_RELAY === '1' ? (write) => { try { write(); } catch (error) { if (input.environment.FAKE_LATE_NO_RELAY_SETTLE !== '1') { sources.delete(turnId); throw error; } saveRefused.add(turnId); } } : beforeHandback)(() => {\\n                fencedSubmit(turn, () => {\\n                  if (dump)"); } { const reply = '            setTimeout(() => {\\n              if (entry.interrupted || active.get(turn.threadId) !== entry) return;\\n'; if (source.split(reply).length !== 2) throw Error('fake engine reply anchor changed'); source = source.replace(reply, reply + '              if (saveRefused.has(turnId)) { active.delete(turn.threadId); emit({ type: "turn.completed", ok: false, stopReason: "submission_refused", threadId: turn.threadId, turnId }); return; }\\n'); } source = source.replace("watchAsk(turn.threadId, turnId);\\n            if (sessionGate && !existsSync(sessionGate)) {", "watchAsk(turn.threadId, turnId);\\n            if (sessionGate && !existsSync(sessionGate) && String(turn.text ?? '').includes('Held door turn')) {"); // the session gate holds only a turn whose line says so: the turn waits inside sendTurn, before its write
      // the copy loaded as ?seen runs under an engine kind Murage sees in full, so its turns start with no outside mark (FAKE_LATE_NO_RELAY, patched above: the Antigravity no-relay order, the prompt goes out through fencedSubmit with NO second beforeSubmit)
      if (url.endsWith('?seen')) { if (!source.includes('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";')) throw Error('fake engine kind anchor changed'); source = source.replace('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";', 'export const LATE_TERMINAL_DRIVER_KIND = "droidAgent";'); }
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    // r19 (Astra :12081): the thread tools' last await (index.ts host.yield, one setImmediate) waits while the row's file thread-yield-hold is
    // there, so the row can change the memory mode inside it. The file holds how many yields still pass first; nothing else of the route changes.
    globalThis.doorThreadYield = async () => { const hold = path.join(process.env.MURAGE_DATA_DIR, 'thread-yield-hold');
      if (fs.existsSync(hold)) { const skip = Number(fs.readFileSync(hold, 'utf8')) || 0;
        if (skip > 0) fs.writeFileSync(hold, String(skip - 1)); else { fs.writeFileSync(hold + '.waiting', '1'); while (fs.existsSync(hold)) await new Promise(resolve => setTimeout(resolve, 20)); } }
      await new Promise(resolve => setImmediate(resolve)); };
    globalThis.doorForgetGate = async () => {
      const file = path.join(process.env.MURAGE_DATA_DIR, 'door-forget-gate');
      if (!fs.existsSync(file + '.armed')) return;
      fs.unlinkSync(file + '.armed');
      fs.writeFileSync(file + '.asked', '');
      while (!fs.existsSync(file)) await new Promise(resolve => setTimeout(resolve, 20));
    };
    // W-R2-ONE-STOP keeps the handback closed through both release deadlines.
    globalThis.doorForgetReleaseTimer = (done, ms) => {
      const gate = path.join(process.env.MURAGE_DATA_DIR, 'memcorelinger-gate');
      return setTimeout(done, fs.existsSync(gate + '.waiting') && !fs.existsSync(gate) ? 0 : ms);
    };
    registerHooks({load(url, context, next) { const result = next(url, context); if (!url.split('?')[0].endsWith('/server/index.ts')) return result;
      const yieldNeedle = 'yield:()=>new Promise<void>(resolve=>setImmediate(resolve)),'; const source = String(result.source);
      if (source.split(yieldNeedle).length !== 2) throw Error('thread recall yield anchor changed');
      const releaseNeedle = 'const timer = setTimeout(end, 8000);';
      if (source.split(releaseNeedle).length !== 2) throw Error('forget release timer anchor changed');
      const start = 'const server = createServer((req, res) => {';
      if (source.split(start).length !== 2) throw Error('notebook fixture server anchor changed');
      const admit = 'const run=directRuns.admit(bot.id,threadId,';
      if (source.split(admit).length !== 2) throw Error('direct dispatch admission anchor changed');
      return {...result, source: source.replace(yieldNeedle, 'yield:()=>globalThis.doorThreadYield(),')
        .replace(admit, 'globalThis.doorProbeDispatch(threadId, userMessage); ' + admit)
        .replace(releaseNeedle, 'const timer = globalThis.doorForgetReleaseTimer(end, 8000);').replace(start, start + \`
        // A write waits for this hold before reaching Settings. Observe the actual HTTP arrival here.
        if (req.method === 'POST' && req.url === '/api/memory/action?wait-by-id' && writersHeldForIndexBuild()) globalThis.doorByIdArrived();
        // Save compiled modules once boot is complete so later SIGKILLs still use the same local cache.
        if (req.url === '/api/desktop-secret') globalThis.doorFlushCompileCache();
        if (req.method === 'POST' && req.url?.startsWith('/fixture/notebook-pass?')) {
          const query = new URL(req.url, 'http://fixture').searchParams;
          const bot = store.bot(query.get('bot') ?? '');
          if (!bot) return json(res, 404, { error: 'notebook fixture bot missing' });
          const roster = { bots: [bot], groups: [] };
          try {
            if (query.get('pass') === 'tracked') ioBudget.withSource('owner-notebook', () => syncTrackedMemoryImports(roster));
            else ioBudget.withSource('memory-notebook', () => migrateDetectedMemoryNotebooks(roster));
            return json(res, 200, { ok: true });
          } catch (error) { return json(res, 500, { error: String(error) }); }
        }
      \`)}; }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
    const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const seen = await import(${JSON.stringify(new URL('./testing/fake-late-terminal-driver.ts', import.meta.url).href + '?seen')});
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(driver => driver.driverKind === 'droidAgent'), 1, seen.makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.memcoredoor = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1'}}; cfg.flux = {apiKey:['sk','flux','fixture','only'].join('-')};
    // r36: memcoreseen's engine proves its close on Stop (a words forget stops the asking turn and needs that proof, rev 5d step 1);
    // memcoreseennoproof is the same engine with no proof (a legacy driver, contracts.ts stopCloseConfirmed undefined): S4-NOPROOF
    cfg.instances.memcoreseen = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1'}};
    cfg.instances.memcoreseennoproof = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1'}};
    // r52 W-NEXT-AFTER-HOLD: the same no-proof engine, its reply 3 s after it takes a turn (the window the stopped held turn's wake fell in)
    cfg.instances.memcoreslownoproof = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_REPLY_DELAY_MS:'3000'}};
    // r37: the same proving engine whose Stop waits on a file (FAKE_LATE_TERMINAL_GATE): a forget is held at its Stop step (S6-REPLY)
    cfg.instances.memcoreseenterm = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1',FAKE_LATE_TERMINAL_GATE:path.join(process.env.MURAGE_DATA_DIR,'memcoreseenterm-term')}};
    // r38: the same engine taking a line into its running turn (FAKE_LATE_STEER; each steer is a line of the dump) (S6-STEER)
    cfg.instances.memcoreseensteer = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1',FAKE_LATE_STEER:'1',FAKE_LATE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'memcoreseensteer-dump.jsonl'),FAKE_LATE_TERMINAL_GATE:path.join(process.env.MURAGE_DATA_DIR,'memcoreseenterm-term')}};
    // r39: the same steering engine that also keeps its session (a steer is only taken into a turn whose session holds): S6-STEER-OPEN
    cfg.instances.memcoresteerkept = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1',FAKE_LATE_STEER:'1',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'memcoresteerkept-dump.jsonl'),FAKE_LATE_TERMINAL_GATE:path.join(process.env.MURAGE_DATA_DIR,'memcoreseenterm-term')}};
    // an engine that keeps its session: it reports one, and its next turn in the chat resumes it (the fixture writes down whether it was told to resume)
    cfg.instances.memcorekept = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_PLAIN_SESSION:'1'}}; for (const [name, fenced] of [['memcoregate', {FAKE_LATE_FENCED_WRITES:'1'}], ['memcoregateplain', {}], ['memcoregatetwo', {FAKE_LATE_TWO_FENCES:'1',FAKE_LATE_OPEN_LAUNCH:'1'}], ['memcoregatenorelay', {FAKE_LATE_TWO_FENCES:'1',FAKE_LATE_OPEN_LAUNCH:'1',FAKE_LATE_NO_RELAY:'1'}], ['memcoregatesettle', {FAKE_LATE_TWO_FENCES:'1',FAKE_LATE_OPEN_LAUNCH:'1',FAKE_LATE_NO_RELAY:'1',FAKE_LATE_NO_RELAY_SETTLE:'1',FAKE_LATE_TEARDOWN:'1'}]]) cfg.instances[name] = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_SESSION_GATE:path.join(process.env.MURAGE_DATA_DIR,name + '-gate'),...fenced}};
    // r50 W-R2-ONE-STOP: the proving engine whose send is held before it hands the turn id back (the run stays dispatching after a confirmed
    // close, index.ts interruptDirectThread), each Stop it is asked for written down (FAKE_LATE_INTERRUPTS)
    cfg.instances.memcorelinger = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1',FAKE_LATE_HANDBACK:'1',FAKE_LATE_PRE_HANDBACK_GATE:path.join(process.env.MURAGE_DATA_DIR,'memcorelinger-gate'),FAKE_LATE_INTERRUPTS:path.join(process.env.MURAGE_DATA_DIR,'memcorelinger-interrupts')}};
    cfg.instances.memcoreflux = {driver:'openai-compat',config:{url:'https://api.fluxrouter.ai/v1',key:cfg.flux.apiKey,model:'door-flux-1'}};
    // r48 W-R1-KINDS: the two other drivers whose tools Murage runs itself, on the same fake address (the key is a fixture word, never sent out)
    cfg.instances.memcoregrok = {driver:'grok',config:{url:'https://api.fluxrouter.ai/v1'},environment:{XAI_API_KEY:'door-fixture'}};
    cfg.instances.memcoreminimax = {driver:'minimax',config:{url:'https://api.fluxrouter.ai/v1'},environment:{MINIMAX_API_KEY:'door-fixture'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(fixture.info.url + '/api/desktop-secret', { headers: { connection: 'close' } })).json() as { secret: string };
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': proof.secret };
};

// Each upgrade starts with its own folder. A preceding case may still owe a log pass or have a live revocation cursor.
async function upgradeFolder() {
  const prior = fixture, priorHeaders = headers;
  testFinished(async () => {
    try {
      if (fixture !== prior) {
        try { await collectRemainingBots(); } finally { await fixture.close(); }
      }
    } finally { fixture = prior; headers = priorHeaders; }
  });
  await launch();
  bootReceipts.push(fixture.info.logPath);
}

const SAVE = '/api/internal/memory/save', SEARCH = '/api/internal/memory/search', FORGET = '/api/internal/memory/forget';
// Every forget answer here also names 'legacy-copy' (q1025-memraw-migrate D-M8): the old layer is still live in this folder and its 1.0.24 copy in
// messages.db holds records, evidence and source versions, so the purge the first forget made owed has not run (it runs at the next start).

type Bot = { id: string; threadId: string };
// the workspace holds 100 bots (index.ts MAX_WORKSPACE_BOTS): every row's bots go after it, also when the row fails before its own delete,
// so a later row can still make its bots in the full file (toolsBot is the one bot a later row reuses)
const madeInRow: string[] = [], madeInFile = new Set<string>(), raceRoomDeletesAfter: string[] = [];
// DESIGN-FORGETFLUX-1026 section 6: a row that fails before removing its fault file (LOSS_FIXTURE) does not drop the answers of the rows after it
afterEach(() => { for (const name of ['memcore-forget-lose', 'memcore-save-lose', 'memcore-forget-lose.watch']) rmSync(join(fixture.info.dataDir, name), { force: true }); });
// A store that is busy for a moment (just after a start) says so and when to ask again; any other refusal, or one that lasts, is reported.
async function deleteBot(id: string) {
  for (const until = Date.now() + 30000;;) {
    const answer = await api('DELETE', `/api/bots/${id}`);
    if (answer.status !== 503 || answer.body?.retryable !== true || Date.now() > until) return answer;
    await new Promise(resolve => setTimeout(resolve, (answer.body.retryAfterSeconds ?? 1) * 1000));
  }
}
afterEach(async () => { for (const id of madeInRow.splice(0)) if (id !== toolsBot?.id) await deleteBot(id).then(({ status, body }) => { if (status !== 200 && status !== 404) refusedDeletes.push(`${id} ${status} ${JSON.stringify(body).slice(0, 160)}`); }, error => { refusedDeletes.push(`${id} ${String(error).slice(0, 80)}`); }); }, 120000);
async function make(name: string, level: 'no-limits' | 'ask' = 'no-limits', instanceId = 'memcoredoor'): Promise<Bot> {
  const created = await api('POST', '/api/bots', { name, modelSelection: { instanceId, model: 'late-1' } });
  expect(created.status).toBe(201);
  madeInRow.push(created.body.bot.id); madeInFile.add(created.body.bot.id);
  if (level === 'ask') return created.body.bot; // a new bot is below No limits (the row checks it)
  expect((await raiseLevel(api, created.body.bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: 'off', computer: 'off', browser: false, composio: false })).status).toBe(200);
  return created.body.bot;
}
let turn = 0;
/** One owner line in the bot's direct chat (or in a room); the engine makes these calls, in order, with the turn's own credential. */
async function run(bot: Bot, plan: Array<{ route: string; body: unknown } | { beforeTools: string }>, roomId?: string, line?: string): Promise<Call[]> {
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify(plan));
  const before = results().length;
  // with a room id the owner's line is said in that room, and the bot answers there
  expect((roomId ? await api('POST', `/api/groups/${roomId}/messages`, { text: `Door turn ${++turn}.` }) : await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line ?? `Door turn ${++turn}.` })).status).toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  expect(results()[before].error, 'the engine reached the tool route').toBeUndefined();
  // whether the turn settled is part of each row's own assertion (`settled`), so a route that ends the turn fails the row, not this helper
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  const until = Date.now() + 30000;
  while (await busy() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
  unsettled += await busy() ? 1 : 0;
  return results()[before].calls;
}
/** DESIGN-FORGETSTART-1026 rev 1 (q1026-fix-unstick1 r5): a words forget whose core delete failed holds its bot, so a second owner turn of
 *  the bot no longer marks the forget's end. The Settings memory status says it: not running any more, and whether the bot is held. */
async function forgetEnded(bot: Bot, timeout = 60000): Promise<'held' | 'open' | 'timeout'> {
  for (const until = Date.now() + timeout; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 100))) {
    const forget = (await api('GET', '/api/memory/status')).body.forget as { running?: boolean; bots?: Array<{ id: string }> } | undefined;
    if (forget && forget.running === false) return forget.bots?.some(entry => entry.id === bot.id) ? 'held' : 'open';
  }
  return 'timeout';
}
async function probeTurn(bot: Bot, timeout = 15000) {
  const text = `Door turn ${++turn}.`, sendId = `door-probe-send-${turn}`;
  const response = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId });
  const result = () => results().find(row => row.sendId === sendId);
  if (response.status === 409 && String(response.body.error).startsWith('memory_busy:')) {
    // Admission precedes background dispatch. A terminal refusal with no admission leaves no work for the queue or engine.
    const log = join(fixture.info.dataDir, 'memcore-door-probes.jsonl');
    expect(existsSync(log) ? readFileSync(log, 'utf8').split('\n') : [], 'the refused send never reached dispatch')
      .not.toContain(JSON.stringify([bot.threadId, sendId]));
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try {
      expect(db.prepare('SELECT status, dispatched FROM owner_sends WHERE thread_id=? AND send_id=?').get(bot.threadId, sendId))
        .toEqual({ status: 'refused', dispatched: 0 });
      expect(db.prepare('SELECT phase, delivery, terminal_outcome, cleanup_owed FROM send_attempts WHERE thread_id=? AND send_id=?').get(bot.threadId, sendId))
        .toEqual({ phase: 'terminal', delivery: 'not_submitted', terminal_outcome: 'refused', cleanup_owed: 0 });
    } finally { db.close(); }
    expect(result()).toBeUndefined();
  } else {
    for (const until = Date.now() + timeout; !result() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
  }
  return { response, result: result() };
}
/** Turns of the running row that did not settle. */
let unsettled = 0;
beforeEach(context => { expect = context.expect; testFinished = context.onTestFinished; unsettled = 0; });
const texts = (call: Call | undefined) => (call?.result?.hits ?? []).map((hit: any) => hit.text);
/** When a save call was made, as the memory mount stamps it (drivers/memory-proxy.ts): each call of this file later than the one before. */
let lastCalled = 0;
const called = () => (lastCalled = Math.max(lastCalled + 1, Date.now()));
const save = (text: string, idempotencyKey: string, replaces?: string) => ({ route: SAVE, body: { text, calledAt: called(), idempotencyKey, ...(replaces ? { replaces } : {}) } });
const find = (query: string) => ({ route: SEARCH, body: { query } });

// Every row carries its own positive control inside the one assertion, so a route that answers nothing fails it too.
// r51 (ASTRA :14406 / :14332 item 2, carried :14134): W-TOOL-FORGET-ROOM runs FIRST in the file. Every row's afterEach deletes its bots and
// each deletion starts a revoke walk; while one is active, the notes a room turn recalls read checking:pending, its retained fence refuses them
// and the owner's room turn is rebuilt as the last resort, with no memory and so no memory mount (index.ts:27674 prepareRoomMemory, roomLastResort).
// After the earlier rows the control column then read offers[0]=false; the walks did not settle within 60 s, so a wait cannot replace the order.
// walks: no revoke walk is active when the room line is posted, so a reorder fails at that column, not at the control.
/** Revoke walks not finished yet (memory_revoke_jobs), read from the server's own database. */
const activeWalks = () => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return Number((db.prepare("SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','seeding')").get() as { n: number }).n); } finally { db.close(); } };
if (group === 'Turns') {
it('W-TOOL-FORGET-ROOM a room turn is not offered memory_forget, and a call for it removes nothing: the owner-only note is still found by the owner', async () => {
  const bot = await make('Door fixture tool forget room', 'no-limits', 'memcoreflux');
  // its delete waits for W-FORGET-RACE-ROOM, the next row, so no revoke walk is active at that row's setup (it deletes this bot after itself)
  madeInRow.splice(madeInRow.indexOf(bot.id), 1); raceRoomDeletesAfter.push(bot.id);
  const room = (await api('POST', '/api/groups', { name: 'Door tool room', memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } })).body.group as { id: string };
  const saved = await fluxSave(bot, 'russet bellows', 'door-tool-room');
  let walks = -1;
  const forgot = await toolTurn(bot, askTool('memory_forget', { noteIds: [saved?.result?.noteId ?? 'none'] }), async () => { walks = activeWalks(); return (await api('POST', `/api/groups/${room.id}/messages`, { text: `Door turn ${++turn}.` })).status; });
  expect({ unsettled, walks, saved: saved?.status, sent: forgot.sent, offers: offers(forgot.requests), asked: forgot.requests[0]?.asked?.endsWith('memory_forget'), removed: (answered(forgot.requests) as any)?.notes, after: await fluxFind(bot, 'russet bellows'), inFile: coreBytes().includes('russet bellows') })
    .toEqual({ unsettled: 0, walks: 0, saved: 200, sent: 202, offers: [true, false], asked: true, removed: undefined, after: ['The fixture keeps russet bellows.'], inFile: true });
}, 300000);

// r15 q1026-int (ASTRA r14 pass 1 High at the old :2209): W-FORGET-RACE-ROOM runs SECOND, before any row deletes a bot, for the reason above.
// Its setup needs a resumed kept room session; with memory on, a room line recalls the bot's note, and while revoke walks are active the
// line is rebuilt fresh, so after the earlier rows (195 walks still active, none settling) held read false in every full-file run. The
// -OFF rows take the memory-off path (no recall) and stay in place. walks: 0 here, so a reorder fails at that column, not at held. W-TOOL-FORGET-ROOM's
// bot is deleted after this row, not before it: its delete started one walk still active here in 1 of 4 final full-file runs (ev dxFinal2).
it('W-FORGET-RACE-ROOM a note forgotten while a resumed room turn waits to be written: the held room line is never sent on the kept session', async () => {
  madeInRow.push(...raceRoomDeletesAfter.splice(0)); // W-TOOL-FORGET-ROOM's bot goes in this row's afterEach
  expect(await raceRoom('active', 'umber gimbals'))
    .toEqual({ unsettled: 0, walks: 0, posts: [202], forgot: 200, set: [], held: true, raced: [false] });
}, 300000);

it('W-SAVE-FIND a note the bot saves lands in its own direct place and is found by its words in a later turn', async () => {
  const bot = await make('Door fixture save');
  const [saved] = await run(bot, [save('The fixture keeps teal lanterns.', 'door-save')]);
  const [found] = await run(bot, [find('teal lanterns')]);
  expect({ unsettled, save: saved?.status, place: saved?.result?.place, saved: saved?.result?.saved, find: found?.status, texts: texts(found) })
    .toEqual({ unsettled: 0, save: 200, place: `direct:${bot.id}`, saved: true, find: 200, texts: ['The fixture keeps teal lanterns.'] });
}, 240000);

// q1026-sinkclass (MAIN-RULING :16227): door.ts masks a secret in the saved words before anything is stored (sink S13).
it('W-SAVE-SECRET a secret in the words the bot saves is masked in the save reply, in a later find and in every byte of the core file', async () => {
  const bot = await make('Door fixture secret');
  const value = 'sk-' + 'w'.repeat(32);
  const [saved] = await run(bot, [save(`The fixture copper gate key is ${value} today.`, 'door-secret')]);
  const [found] = await run(bot, [find('copper gate')]);
  expect({ unsettled, save: saved?.status, saved: saved?.result?.saved, find: found?.status, texts: texts(found), core: coreBytes().includes(value), reply: JSON.stringify([saved, found]).includes(value) })
    .toEqual({ unsettled: 0, save: 200, saved: true, find: 200, texts: [`The fixture copper gate key is «redacted ${value.length} chars» today.`], core: false, reply: false });
}, 240000);

it("W-PLACE another bot of the same owner reads nothing of this bot's place", async () => {
  const one = await make('Door fixture place one'), two = await make('Door fixture place two');
  await run(one, [save('The fixture keeps coral anchors.', 'door-place')]);
  const [own] = await run(one, [find('coral anchors')]);
  const [other] = await run(two, [find('coral anchors')]);
  expect({ unsettled, own: texts(own), other: other?.status, otherTexts: texts(other) })
    .toEqual({ unsettled: 0, own: ['The fixture keeps coral anchors.'], other: 200, otherTexts: [] });
}, 240000);

// q1025-memraw-forget r34: placed early and deletes its bots, so it runs before the suite reaches MAX_WORKSPACE_BOTS (later rows
// inherit that limit; q1026-memint FINDING :13273). C1-KILL-STEP4 is at the end of the file.
// DESIGN-FORGETONE2-1026 rev 5d witness G1 (MAIN-RULING :13369 (5)) and the words half of S1. Entry: the shipped
// tool route of a started server (memory/routes.ts memoryAgentRoute, the gate before the core dispatch -> memory/forget-one.ts forgetOne)
// with the turn's own credential. The memcoredoor engine marks each of its turns as having read outside content; memcoreseen does not.
// Base c2571a2843: the gate sat after the core dispatch, so a noteIds forget from an outside turn reached the core door, and the core door
// refused every {words} call by its strict schema (door.ts:174): the snapshot differs in the refusal codes and in the chat row.
// Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9 (MAIN-RULING :34511/:34571): the clean bot's chat row is kept
// byte for byte; the words forget is proven by the note file and by the row leaving the clean bot's next engine input (handed before, not after).
it('G1-OUTSIDE a turn that read outside content is refused MEMORY_FORGET_OUTSIDE_TURN for words and for noteIds and removes nothing; the owner turn with no outside read forgets the same shapes, its chat row is kept as said and is no longer handed to the engine', async () => {
  const outside = await make('Door fixture g1 outside'), clean = await make('Door fixture g1 clean', 'no-limits', 'memcoreseen');
  try {
  const [kept] = await run(outside, [save('The fixture keeps umber tassels.', 'door-g1-o')]);
  const [mine, other] = await run(clean, [save('The fixture keeps umber tassels too.', 'door-g1-c'), save('The fixture keeps saffron cords.', 'door-g1-c2')]);
  await run(clean, [], undefined, 'Remember the umber tassels in the hall.');
  const [byWords] = await run(outside, [{ route: FORGET, body: { words: ['umber tassels'] } }]);
  const [byIds] = await run(outside, [{ route: FORGET, body: { noteIds: [kept?.result?.noteId ?? 'none'] } }]);
  const [ctlIds] = await run(clean, [{ route: FORGET, body: { noteIds: [other?.result?.noteId ?? 'none'] } }]);
  const pre = await keptTurn(clean);
  // the asking turn is stopped before the answer can reach it (rev 5d section 3), so its own call's status is not part of the snapshot
  await run(clean, [{ route: FORGET, body: { words: ['umber tassels'] } }]);
  const post = await keptTurn(clean);
  const [outsideAfter] = await run(outside, [find('umber tassels')]);
  const chat = JSON.stringify((await api('GET', `/api/threads/${clean.threadId}/messages?limit=100`)).body);
  const code = (call: Call | undefined) => [call?.status, String(call?.result?.error ?? '').split(':')[0]];
  expect({ unsettled, saved: [kept?.status, mine?.status, other?.status], outside: [code(byWords), code(byIds)], control: ctlIds?.status, outsideKept: texts(outsideAfter),
    cleanFile: [coreBytes().includes('saffron cords'), coreBytes().includes('umber tassels too')], chat: [chat.includes('Remember the umber tassels in the hall.'), chat.includes('[forgotten]')],
    handed: [pre.has('Remember the umber tassels in the hall.'), post.has('umber tassels')] })
    .toEqual({ unsettled: 0, saved: [200, 200, 200], outside: [[403, 'MEMORY_FORGET_OUTSIDE_TURN'], [403, 'MEMORY_FORGET_OUTSIDE_TURN']], control: 200, outsideKept: ['The fixture keeps umber tassels.'],
      cleanFile: [false, false], chat: [true, false], handed: [true, false] });
  } finally { for (const made of [outside, clean]) await api('DELETE', `/api/bots/${made.id}`); }
}, 300000);

// S4 owner direct control: even an engine with no close proof keeps this turn running and receives the words Forget result.
it('S4-NOPROOF a words forget keeps the owner turn even when its engine cannot prove a Stop', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture s4 noproof', 'no-limits', 'memcoreseennoproof');
  const mdb = join(fixture.info.dataDir, 'messages.db');
  const callRows = () => { const db = new DatabaseSync(mdb, { readOnly: true });
    try { return Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id=?`).get(bot.id) as { n: number }).n); } finally { db.close(); } };
  try {
    const [saved] = await run(bot, [save('The fixture keeps russet bobbins.', 'door-s4')]);
    await run(bot, [], undefined, 'The russet bobbins are mine.');
    const [forgot] = await run(bot, [{ route: FORGET, body: { words: ['russet bobbins'] } }]);
    console.log('S4-NOPROOF forget answer', JSON.stringify(forgot ?? null));
    const [found] = await run(bot, [find('russet bobbins')]);
    const chat = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body), next = await keptTurn(bot);
    // ADDENDUM 2 items 1 and 9 (MAIN-RULING :34571): the owner's line is kept as said; the done forget leaves it out of the next engine input
    expect({ saved: saved?.status, forgot: forgot?.status, found: texts(found), chat: chat.includes('The russet bobbins are mine.'), handed: next.has('The russet bobbins are mine.'), callRows: callRows() }, 'S4-NOPROOF')
      .toEqual({ saved: 200, forgot: 200, found: [], chat: true, handed: false, callRows: 0 });
  } finally { await api('DELETE', `/api/bots/${bot.id}`); }
}, 300000);

// q1025-memraw-forget r37, Astra 12eb79e8d3 High (rev 5d step 1, witness S4 row "a routine run of the bot is live"). Entry: the shipped tool
// route of a started server (a real owner turn's memory_forget {words}) while a routine run of the same bot, started by POST /api/routines/:id/run,
// is open in the engine (plan step hold). The forget's Stop reaches that run through routines.cancelRun, whose own interrupt gets this
// engine's close proof (memcoreseen, FAKE_LATE_STOP_PROOF) and releases the run; the proof has to come back through the cancel.
// Base 12eb79e8d3: the cancel's interrupt dropped the proof (index.ts interruptTurn callback) and the second interrupt found the generation
// gone, so the confirmed close counted as unconfirmed: 409, the note is still found and the chat keeps the words.
// S4-ROUTINE-NOPROOF is the same row whose routine turn gets no proof of its close (the asking turn still proves its own): the cancel's
// interrupt is not a proof, so the forget is refused (409) and deletes nothing (an always-closed cancel would delete while that turn may write).
const s4Routine = async (instanceId: string, words: string, routineLine = 'Door turn') => {
  const bot = await make(`Door fixture s4 routine ${instanceId}`, 'no-limits', instanceId);
  const plan = join(fixture.info.dataDir, 'memcore-door-plan.json'), hold = `door-s4-routine-${Date.now()}`;
  let routineId = '';
  try {
    const [saved] = await run(bot, [save(`The fixture keeps ${words}.`, `door-s4-routine-${instanceId}`)]);
    await run(bot, [], undefined, `The ${words} are mine.`);
    writeFileSync(plan, JSON.stringify([{ say: 'Routine fixture reply.' }, { hold }]));
    const created = await api('POST', '/api/routines', { name: 'Door routine s4', prompt: `${routineLine} ${++turn}.`, botId: bot.id, enabled: false, schedule: { type: 'interval', everyMinutes: 30, anchorAt: Date.now() } });
    routineId = created.body.routine?.id ?? '';
    const before = results().length;
    const ran = (await api('POST', `/api/routines/${routineId}/run`, {})).status;
    // the routine's turn has run its plan and is held open in the engine (results are written before the hold)
    if (ran === 201) await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    const [forgot] = await run(bot, [{ route: FORGET, body: { words: [words] } }]);
    console.log('S4-ROUTINE forget answer', instanceId, JSON.stringify(forgot ?? null));
    const [found] = await run(bot, [find(words)]);
    const chat = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body), next = await keptTurn(bot);
    // ADDENDUM 2 items 1 and 9 (MAIN-RULING :34571): the owner's line is kept as said; a done forget leaves it out of the next engine input
    return { saved: saved?.status, ran, found: texts(found), chat: [chat.includes(`The ${words} are mine.`), chat.includes('[forgotten]')], handed: next.has(`The ${words} are mine.`) };
  } finally {
    writeFileSync(join(fixture.info.dataDir, hold), '');
    if (routineId) await api('DELETE', `/api/routines/${routineId}`);
    await api('DELETE', `/api/bots/${bot.id}`);
  }
};
// Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9 (MAIN-RULING :34511/:34571): the chat line is kept as said, and
// the done forget is proven by the note and by the line leaving the next engine input (the refused NOPROOF row still hands it).
it('S4-ROUTINE a words forget while a routine run of the bot is open on an engine that proves its close stops the run and deletes: the note is gone, the chat line is kept and no longer handed to the engine', async () => {
  expect(await s4Routine('memcoreseen', 'cerise toggles'), 'S4-ROUTINE')
    .toEqual({ saved: 200, ran: 201, found: [], chat: [true, false], handed: false });
}, 300000);
it('S4-ROUTINE-NOPROOF the same forget while the routine run is open on an engine that gives no proof is refused and deletes nothing', async () => {
  expect(await s4Routine('memcoreseen', 'ochre toggles', 'Unproven stop door turn'), 'S4-ROUTINE-NOPROOF')
    .toEqual({ saved: 200, ran: 201, found: ['The fixture keeps ochre toggles.'], chat: [true, false], handed: true });
}, 300000);

// S4 Settings cases: the live owner turn is held in its engine while the Settings phrase delete runs. It resumes and says the
// redacted text on both engines, including the engine without a close proof.
const s4Settings = async (instanceId: string, words: string) => {
  const bot = await make(`Door fixture s4 settings ${instanceId}`, 'no-limits', instanceId);
  const plan = join(fixture.info.dataDir, 'memcore-door-plan.json'), hold = `door-s4-settings-${Date.now()}`;
  try {
    const [saved] = await run(bot, [save(`The fixture keeps ${words}.`, `door-s4-settings-${instanceId}`)]);
    await run(bot, [], undefined, `The ${words} are mine.`);
    // positive control (Opus r5): before the forget the line is in the engine input, so handed:false below is the forget's doing
    const handedBefore = (await keptTurn(bot)).has(`The ${words} are mine.`);
    writeFileSync(plan, JSON.stringify([{ say: 'Held fixture reply.' }, { hold }, { then: `The ${words} are still mine.` }]));
    const before = results().length;
    const sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    // the turn has run its plan and is held open in the engine (results are written before the hold)
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-s4-settings` });
    console.log('S4-SETTINGS forget answer', instanceId, forgot.status, JSON.stringify(forgot.body ?? null).slice(0, 300));
    writeFileSync(join(fixture.info.dataDir, hold), '');
    const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
    // Opus r8 Low: the stopped turn must end; a turn still busy after 30 s fails here instead of reading the chat early
    await expect.poll(busy, { interval: 100, timeout: 30000 }).toBe(false);
    const [found] = await run(bot, [find(words)]);
    const chat = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body), next = await keptTurn(bot);
    // ADDENDUM 2 items 1 and 9 (MAIN-RULING :34571): the owner's line is kept as said and never rewritten; a done forget leaves the line out of
    // the next engine input. Turnkeep (Sean 12-09): the owner's turn is not stopped, so it writes its reply back with the words left out.
    return { saved: saved?.status, sent, forgot: forgot.status, found: texts(found), chat: [chat.includes(`The ${words} are mine.`), chat.includes(`The ${words} are still mine.`), chat.includes('The [forgotten] are mine.')], continued: chat.includes('The [forgotten] are still mine.'), handedBefore, handed: next.has(`The ${words} are mine.`) };
  } finally {
    writeFileSync(join(fixture.info.dataDir, hold), '');
    await api('DELETE', `/api/bots/${bot.id}`);
  }
};
// Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9 (MAIN-RULING :34511/:34571): the owner's line is kept as said and
// the line leaves the next engine input. Merged with q1026-turnkeep (Sean 1.0.25 revokekeep, 12-09): the Forget does not stop the owner's turn, so
// the NOPROOF engine needs no close proof: both rows delete and the kept turn writes its reply back with the words left out.
it('S4-SETTINGS a Settings phrase forget keeps the owner turn and removes the note; the chat line is kept and no longer handed to the engine', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  expect(await s4Settings('memcoreseen', 'jade spindles'), 'S4-SETTINGS')
    .toEqual({ saved: 200, sent: 202, forgot: 200, found: [], chat: [true, false, false], continued: true, handedBefore: true, handed: false });
}, 300000);
it('S4-SETTINGS-NOPROOF a Settings phrase forget keeps the owner turn even when its engine cannot prove a Stop; the chat line is kept and no longer handed to the engine', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  expect(await s4Settings('memcoreseennoproof', 'jade bobbins'), 'S4-SETTINGS-NOPROOF')
    .toEqual({ saved: 200, sent: 202, forgot: 200, found: [], chat: [true, false, false], continued: true, handedBefore: true, handed: false });
}, 300000);

// The tool's own phrase forget, same class (memory/routes.ts -> forgetPhraseStopped with the bot's reach -> memcore/door.ts phrase path). Entry: a
// real owner turn's memory_forget {phrase} while another turn of the bot is open in its second chat and will say the words once it goes on.
// Base 39355f2573: the door swept the bot's chats with no Stop, so the open turn wrote the words back into the second chat after the sweep.
it('S4-TOOLPHRASE an owner phrase forget keeps the other owner turn and cleans its stored reply', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture s4 toolphrase', 'no-limits', 'memcoreseen');
  const plan = join(fixture.info.dataDir, 'memcore-door-plan.json'), hold = `door-s4-toolphrase-${Date.now()}`, words = 'jade grommets';
  try {
    const [saved] = await run(bot, [save(`The fixture keeps ${words}.`, 'door-s4-toolphrase')]);
    const second = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Door fixture s4 toolphrase chat' })).body.task?.threadId as string;
    writeFileSync(plan, JSON.stringify([{ say: 'Held fixture reply.' }, { hold }, { then: `The ${words} are still mine.` }]));
    const before = results().length;
    const sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: second, text: `Door turn ${++turn}.` })).status;
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    const [forgot] = await run(bot, [{ route: FORGET, body: { phrase: words, idempotencyKey: `${Date.now()}-door-s4-toolphrase` } }]);
    console.log('S4-TOOLPHRASE forget answer', JSON.stringify(forgot ?? null).slice(0, 300));
    writeFileSync(join(fixture.info.dataDir, hold), '');
    const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
    for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
    const [found] = await run(bot, [find(words)]);
    const chat = JSON.stringify((await api('GET', `/api/threads/${second}/messages?limit=100`)).body);
    expect({ saved: saved?.status, sent, found: texts(found), chat: [chat.includes('Held fixture reply.'), chat.includes(words)] }, 'S4-TOOLPHRASE')
      .toEqual({ saved: 200, sent: 202, found: [], chat: [true, false] });
  } finally {
    writeFileSync(join(fixture.info.dataDir, hold), '');
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

// q1025-memraw-forget r37, Astra/Fable 93c1f4649a H2 (MAIN :13369 (1), rev 5d section 1 "the gate", witness S6 second row). Entry: the shipped
// send route of a started server (POST /api/bots/:id/messages with replyToId, index.ts resolveReplyTarget) while a words forget of the same bot
// holds the gate before the delete. The reply line in the bot's second chat quotes a line that holds the words; it waits at the gate, and the Forget then
// rewrites the quoted line. The engine's prompt for the reply turn is the witness: it quotes the line as it is after the forget.
// Base 12eb79e8d3: the route's copy of the quoted line, read before the wait, is put in the prompt with the forgotten words.
it('S6-REPLY a reply line that waited at the gate while a forget ran is answered with the quoted line left out whole: the owner line kept as said, no forgotten word in the prompt', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture s6 reply', 'no-limits', 'memcoreseenterm');
  const plan = join(fixture.info.dataDir, 'memcore-door-plan.json'), term = join(fixture.info.dataDir, 'door-forget-gate');
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  const idle = async () => { for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100)); unsettled += await busy() ? 1 : 0; };
  const shown = async (threadId: string) => (await api('GET', `/api/threads/${threadId}/messages?limit=100`)).body;
  try {
    for (const file of [term, `${term}.asked`]) rmSync(file, { force: true });
    writeFileSync(`${term}.armed`, '');
    const second = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Door fixture s6 second chat' })).body.task?.threadId as string;
    writeFileSync(plan, '[]');
    let before = results().length;
    const said = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: second, text: 'The amber rivets are mine.' })).status;
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    await idle();
    const quoted = ((await shown(second)).messages as Array<{ id: string; text?: string }>).find(message => message.text === 'The amber rivets are mine.')?.id;
    writeFileSync(plan, JSON.stringify([{ route: FORGET, body: { words: ['amber rivets'] } }]));
    const asked = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    // The live Forget gate is shut and its delete has not run yet.
    await expect.poll(() => existsSync(`${term}.asked`), { timeout: 60000 }).toBe(true);
    console.log('S6-REPLY forget held at its Stop', said, asked, Boolean(quoted));
    writeFileSync(plan, '[]');
    // the send route reads the quoted line, writes the send row and then waits at the gate (its answer comes once the forget ends)
    const replying = api('POST', `/api/bots/${bot.id}/messages`, { threadId: second, text: 'Door s6 reply line.', replyToId: quoted });
    const sendRows = () => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
      try { return Number((db.prepare("SELECT count(*) AS n FROM owner_sends WHERE thread_id=? AND reply_to_id=?").get(second, quoted ?? '') as { n: number }).n); } finally { db.close(); } };
    await expect.poll(sendRows, { timeout: 30000 }).toBe(1);
    console.log('S6-REPLY send row written; forget held', existsSync(`${term}.asked`), existsSync(`${term}.emitted`));
    writeFileSync(term, 'open');
    const replied = (await replying).status;
    for (const until = Date.now() + 60000; !results().some(entry => (entry.prompt ?? '').includes('Door s6 reply line.')) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 200));
    await idle();
    const prompt = results().find(entry => (entry.prompt ?? '').includes('Door s6 reply line.'))?.prompt ?? '';
    const chat = JSON.stringify(await shown(second));
    // the quoted excerpt itself (replies.ts promptWithReply), so a turn that drops the quote fails too
    const excerpt = prompt.split('--- quoted excerpt ---')[1]?.split('--- end quoted excerpt ---')[0]?.trim() ?? null;
    // re-pinned (q1026-forgetwindow r25, MAIN-RULING :36897 (4)) to DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1 (the owner's line is kept as
    // said, never rewritten to [forgotten]) and ADDENDUM 3 item 1 (a recorded line is left out of engine input whole, never quoted): the reply
    // line is answered, its prompt carries no quoted excerpt and none of the words, and the bot ends idle
    expect({ said, quoted: Boolean(quoted), asked, replied, prompt: [prompt.includes('Door s6 reply line.'), prompt.includes('amber rivets'), excerpt], chat: [chat.includes('The amber rivets are mine.'), chat.includes('[forgotten]')], idle: !(await busy()) }, 'S6-REPLY')
      .toEqual({ said: 202, quoted: true, asked: 202, replied: 202, prompt: [true, false, null], chat: [true, false], idle: true });
  } finally {
    writeFileSync(term, 'open');
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

// q1025-memraw-forget r38, Fable :13546 / Astra :13551 H2 sibling sites (index.ts drainQueuedSends start, admitDirectSend steer). Entry: the shipped
// send route of a started server (POST /api/bots/:id/messages with replyToId) into a chat where a turn of the bot is open, so the line is queued
// behind it (this engine takes no steer). The words Forget is then held at the gate before the delete; the
// turn ends on its own meanwhile, so the queued line drains while the forget has deleted nothing yet. The drained turn's prompt is the witness.
// Base 39355f2573: the drain rendered the quote when it drained, before the forget's delete, so the old words went to the engine after the forget.
it('S6-QUEUED a queued reply line that drains while a forget is held is held as the refused chip with its own words: no forgotten word reaches the engine, the bot ends idle', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture s6 queued', 'no-limits', 'memcoreseenterm');
  const plan = join(fixture.info.dataDir, 'memcore-door-plan.json'), term = join(fixture.info.dataDir, 'door-forget-gate'), hold = `door-s6-queued-${Date.now()}`;
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  const idle = async () => { for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100)); unsettled += await busy() ? 1 : 0; };
  const shown = async (threadId: string) => (await api('GET', `/api/threads/${threadId}/messages?limit=100`)).body;
  try {
    for (const file of [term, `${term}.asked`]) rmSync(file, { force: true });
    writeFileSync(`${term}.armed`, '');
    const second = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Door fixture s6 queued chat' })).body.task?.threadId as string;
    writeFileSync(plan, '[]');
    let before = results().length;
    const said = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: second, text: 'The amber pulleys are mine.' })).status;
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    await idle();
    const quoted = ((await shown(second)).messages as Array<{ id: string; text?: string }>).find(message => message.text === 'The amber pulleys are mine.')?.id;
    // a turn of the bot is open in the second chat; the reply line is queued behind it
    writeFileSync(plan, JSON.stringify([{ say: 'Held s6 queued reply.' }, { hold }]));
    before = results().length;
    const held = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: second, text: `Door turn ${++turn}.` })).status;
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    const replied = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: second, text: 'Door s6 queued line.', replyToId: quoted })).status;
    // The live Forget gate is shut and its delete has not run yet.
    const sinceForget = results().length;
    writeFileSync(plan, JSON.stringify([{ route: FORGET, body: { words: ['amber pulleys'] } }]));
    const asked = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    await expect.poll(() => existsSync(`${term}.asked`), { timeout: 60000 }).toBe(true);
    writeFileSync(plan, '[]');
    // the open turn ends on its own: the queued line drains (it is in the chat) while the forget is still held
    writeFileSync(join(fixture.info.dataDir, hold), '');
    await expect.poll(async () => JSON.stringify(await shown(second)).includes('Door s6 queued line.'), { timeout: 60000 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 1500));
    console.log('S6-QUEUED drained while the forget is held', said, held, replied, asked, existsSync(`${term}.emitted`));
    writeFileSync(term, 'open');
    const chips = async (threadId: string) => ((await api('GET', '/api/bots?messages=0')).body.pendingSends?.[threadId] ?? []) as Array<{ state: string; text: string; noticeDetail?: string }>;
    const line = 'Door s6 queued line.', chip = async () => (await chips(second)).filter(entry => entry.text === line).map(entry => [entry.state, entry.noticeDetail]);
    const reached = () => results().filter(entry => (entry.prompt ?? '').includes(line)).length;
    for (const until = Date.now() + 60000; !(await chip()).length && !reached() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 200));
    await idle();
    await new Promise(resolve => setTimeout(resolve, 1500));
    const chat = JSON.stringify(await shown(second));
    // re-pinned (q1026-forgetwindow r25, MAIN-RULING :36897 (4)) to the hold rule (MAIN-RULING :36573 (i); send-store.ts holdForgottenWaiting,
    // index.ts startTurn queuedDrain): the quoted line is kept for the owner as said (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1), so a reply
    // that waited while the Forget recorded it is HELD as the refused chip with its own words, never sent with or without the quote; no engine
    // input after the forget holds the words, and the bot ends idle
    expect({ said, quoted: Boolean(quoted), held, replied, asked, chip: await chip(), reached: reached(), words: results().slice(sinceForget).some(entry => (entry.prompt ?? '').includes('amber pulleys')), chat: [chat.includes('The amber pulleys are mine.'), chat.includes('[forgotten]')], idle: !(await busy()) }, 'S6-QUEUED')
      .toEqual({ said: 202, quoted: true, held: 202, replied: 202, asked: 202, chip: [['refused', 'forgotten']], reached: 0, words: false, chat: [true, false], idle: true });
  } finally {
    writeFileSync(term, 'open');
    writeFileSync(join(fixture.info.dataDir, hold), '');
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

// The steer site of the same class: a line sent into the open turn while the forget is held at its Stop. Base 39355f2573: the engine takes it
// into the turn (a steer) with the quote read before the forget's delete. Now the line is queued while the gate is shut and drains after it.
it('S6-STEER a reply line sent into an open turn while a forget is held is not steered with the old quote: it is held as the refused chip, no forgotten word reaches the engine', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture s6 steer', 'no-limits', 'memcoreseensteer');
  const plan = join(fixture.info.dataDir, 'memcore-door-plan.json'), term = join(fixture.info.dataDir, 'door-forget-gate'), hold = `door-s6-steer-${Date.now()}`;
  const dump = join(fixture.info.dataDir, 'memcoreseensteer-dump.jsonl');
  const steers = () => existsSync(dump) ? readFileSync(dump, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.steered && String(entry.text).includes('Door s6 steer line.')).map(entry => String(entry.text)) : [];
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  const idle = async () => { for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100)); unsettled += await busy() ? 1 : 0; };
  const shown = async (threadId: string) => (await api('GET', `/api/threads/${threadId}/messages?limit=100`)).body;
  try {
    for (const file of [term, `${term}.asked`]) rmSync(file, { force: true });
    writeFileSync(`${term}.armed`, '');
    const second = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Door fixture s6 steer chat' })).body.task?.threadId as string;
    writeFileSync(plan, '[]');
    let before = results().length;
    const said = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: second, text: 'The amber hinges are mine.' })).status;
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    await idle();
    const quoted = ((await shown(second)).messages as Array<{ id: string; text?: string }>).find(message => message.text === 'The amber hinges are mine.')?.id;
    writeFileSync(plan, JSON.stringify([{ say: 'Held s6 steer reply.' }, { hold }]));
    before = results().length;
    const held = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: second, text: `Door turn ${++turn}.` })).status;
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    const sinceForget = results().length;
    writeFileSync(plan, JSON.stringify([{ route: FORGET, body: { words: ['amber hinges'] } }]));
    const asked = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    // The live Forget gate is shut and its delete has not run yet.
    await expect.poll(() => existsSync(`${term}.asked`), { timeout: 60000 }).toBe(true);
    writeFileSync(plan, '[]');
    const replying = api('POST', `/api/bots/${bot.id}/messages`, { threadId: second, text: 'Door s6 steer line.', replyToId: quoted });
    await new Promise(resolve => setTimeout(resolve, 1500));
    console.log('S6-STEER line sent while the forget is held', said, held, asked, steers().length);
    writeFileSync(join(fixture.info.dataDir, hold), '');
    writeFileSync(term, 'open');
    const replied = (await replying).status;
    const chips = async (threadId: string) => ((await api('GET', '/api/bots?messages=0')).body.pendingSends?.[threadId] ?? []) as Array<{ state: string; text: string; noticeDetail?: string }>;
    const line = 'Door s6 steer line.', chip = async () => (await chips(second)).filter(entry => entry.text === line).map(entry => [entry.state, entry.noticeDetail]);
    const reached = () => steers().length + results().filter(entry => (entry.prompt ?? '').includes(line)).length;
    for (const until = Date.now() + 60000; !(await chip()).length && !reached() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 200));
    await idle();
    await new Promise(resolve => setTimeout(resolve, 1500));
    const steered = JSON.stringify(existsSync(dump) ? readFileSync(dump, 'utf8').split('\n').filter(Boolean).map(entry => JSON.parse(entry)).filter(entry => entry.steered) : []);
    const chat = JSON.stringify(await shown(second));
    // re-pinned (q1026-forgetwindow r25, MAIN-RULING :36897 (4)) to the hold rule (MAIN-RULING :36573 (i); send-store.ts holdForgottenWaiting,
    // index.ts startTurn queuedDrain): the quoted line is kept for the owner as said (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1), so a reply
    // that waited while the Forget recorded it is HELD as the refused chip with its own words, never sent with or without the quote; no engine
    // input after the forget holds the words, and the bot ends idle
    expect({ said, quoted: Boolean(quoted), held, asked, replied, chip: await chip(), reached: reached(), words: steered.includes('amber hinges') || results().slice(sinceForget).some(entry => (entry.prompt ?? '').includes('amber hinges')), chat: [chat.includes('The amber hinges are mine.'), chat.includes('[forgotten]')], idle: !(await busy()) }, 'S6-STEER')
      .toEqual({ said: 202, quoted: true, held: 202, asked: 202, replied: 202, chip: [['refused', 'forgotten']], reached: 0, words: false, chat: [true, false], idle: true });
  } finally {
    writeFileSync(term, 'open');
    writeFileSync(join(fixture.info.dataDir, hold), '');
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

// r39, Fable :13593 / Opus :13595 High (the steer branch itself, index.ts admitDirectSend `forgetGateState() === "open"`): S6-STEER above is
// queued on base too (the forget stops the open turn before the line comes). Here the forget is the owner's Settings forget of a phrase
// (reach: every bot, in store order: newest first), so while it waits on the Stop of bot A (made last, Stop held on the engine's term file)
// the turn of bot B (made before it, an engine that takes lines mid-turn and keeps its session) is still open and steerable. A reply line sent into B's turn then: on base it
// was steered into the running turn with the quote read before the delete (the old words reached the engine); on the tip it is queued and
// the drain renders its quote after the forget.
it('S6-STEER-OPEN a reply line sent into a still-open turn of another bot while a Settings forget is held is queued, not steered with the old quote, and held as the refused chip', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  // the forget stops bots newest first (store.bots), so the bot whose Stop is held is made last
  const bot = await make('Door fixture s6 open steer', 'no-limits', 'memcoresteerkept');
  const first = await make('Door fixture s6 open first', 'no-limits', 'memcoreseenterm');
  const plan = join(fixture.info.dataDir, 'memcore-door-plan.json'), term = join(fixture.info.dataDir, 'door-forget-gate'), stamp = Date.now();
  const holdA = `door-s6-open-a-${stamp}`, holdB = `door-s6-open-b-${stamp}`, dump = join(fixture.info.dataDir, 'memcoresteerkept-dump.jsonl');
  const steers = () => existsSync(dump) ? readFileSync(dump, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(entry => entry.steered && String(entry.text).includes('Door s6 open line.')).map(entry => String(entry.text)) : [];
  const busy = async (id: string) => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === id)?.busy === true;
  const idle = async (id: string) => { for (const until = Date.now() + 30000; await busy(id) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100)); unsettled += await busy(id) ? 1 : 0; };
  const shown = async (threadId: string) => (await api('GET', `/api/threads/${threadId}/messages?limit=100`)).body;
  const start = async (who: Bot, steps: unknown[], text: string) => {
    writeFileSync(plan, JSON.stringify(steps));
    const before = results().length;
    const status = (await api('POST', `/api/bots/${who.id}/messages`, { threadId: who.threadId, text })).status;
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    return status;
  };
  try {
    for (const file of [term, `${term}.asked`]) rmSync(file, { force: true });
    writeFileSync(`${term}.armed`, '');
    const said = await start(bot, [], 'The amber latches are mine.');
    await idle(bot.id);
    const quoted = ((await shown(bot.threadId)).messages as Array<{ id: string; text?: string }>).find(message => message.text === 'The amber latches are mine.')?.id;
    const heldA = await start(first, [{ say: 'Held s6 open first.' }, { hold: holdA }], `Door turn ${++turn}.`);
    const heldB = await start(bot, [{ say: 'Held s6 open steer.' }, { hold: holdB }], `Door turn ${++turn}.`);
    writeFileSync(plan, '[]');
    const sinceForget = results().length;
    const forgetting = api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'amber latches', idempotencyKey: `${stamp}-door-s6-open` });
    // The live Forget gate is shut and its delete has not run yet.
    await expect.poll(() => existsSync(`${term}.asked`), { timeout: 60000 }).toBe(true);
    const open = await busy(bot.id);
    const reply = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Door s6 open line.', replyToId: quoted }), replied = reply.status;
    await new Promise(resolve => setTimeout(resolve, 1500));
    console.log('S6-STEER-OPEN line sent while the forget is held', said, heldA, heldB, open, replied, JSON.stringify(reply.body ?? null).slice(0, 200), steers().length);
    for (const hold of [holdA, holdB]) writeFileSync(join(fixture.info.dataDir, hold), '');
    writeFileSync(term, 'open');
    const forgot = (await forgetting).status;
    const chips = async (threadId: string) => ((await api('GET', '/api/bots?messages=0')).body.pendingSends?.[threadId] ?? []) as Array<{ state: string; text: string; noticeDetail?: string }>;
    const line = 'Door s6 open line.', chip = async () => (await chips(bot.threadId)).filter(entry => entry.text === line).map(entry => [entry.state, entry.noticeDetail]);
    const reached = () => steers().length + results().filter(entry => (entry.prompt ?? '').includes(line)).length;
    for (const until = Date.now() + 60000; !(await chip()).length && !reached() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 200));
    await idle(bot.id);
    await idle(first.id);
    await new Promise(resolve => setTimeout(resolve, 1500));
    const steered = JSON.stringify(existsSync(dump) ? readFileSync(dump, 'utf8').split('\n').filter(Boolean).map(entry => JSON.parse(entry)).filter(entry => entry.steered) : []);
    const chat = JSON.stringify(await shown(bot.threadId));
    // re-pinned (q1026-forgetwindow r25, MAIN-RULING :36897 (4)) to the hold rule (MAIN-RULING :36573 (i); send-store.ts holdForgottenWaiting,
    // index.ts startTurn queuedDrain): the quoted line is kept for the owner as said (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1), so a reply
    // that waited while the Forget recorded it is HELD as the refused chip with its own words, never sent with or without the quote; no engine
    // input after the forget holds the words, and the bot ends idle
    expect({ said, quoted: Boolean(quoted), heldA, heldB, open, replied, forgot, chip: await chip(), reached: reached(), words: steered.includes('amber latches') || results().slice(sinceForget).some(entry => (entry.prompt ?? '').includes('amber latches')), chat: [chat.includes('The amber latches are mine.'), chat.includes('[forgotten]')], idle: [!(await busy(bot.id)), !(await busy(first.id))] }, 'S6-STEER-OPEN')
      .toEqual({ said: 202, quoted: true, heldA: 202, heldB: 202, open: true, replied: 202, forgot: 200, chip: [['refused', 'forgotten']], reached: 0, words: false, chat: [true, false], idle: [true, true] });
  } finally {
    writeFileSync(term, 'open');
    for (const hold of [holdA, holdB]) writeFileSync(join(fixture.info.dataDir, hold), '');
    await api('DELETE', `/api/bots/${bot.id}`);
    await api('DELETE', `/api/bots/${first.id}`);
  }
}, 300000);

// r34: the bots that forget in W-BY, W-FORGET and GUARD-SAVE-CUT run on memcoreseen (no outside mark at the turn start): MAIN :13369 (5)
// refuses a forget of any shape from a turn that read outside content, which every memcoredoor turn is marked as (G1-OUTSIDE).
it("W-BY another bot cannot forget this bot's note, by the note's id or by its record's id", async () => {
  const one = await make('Door fixture by one'), two = await make('Door fixture by two', 'no-limits', 'memcoreseen');
  const [saved] = await run(one, [save('The fixture keeps ivory compasses.', 'door-by')]);
  const [hit] = await run(one, [find('ivory compasses')]);
  const [byNote, byRecord] = await run(two, [
    { route: FORGET, body: { noteIds: [saved?.result?.noteId ?? 'none'] } },
    { route: FORGET, body: { recordIds: [hit?.result?.hits?.[0]?.id ?? 'none'] } }]);
  const [still] = await run(one, [find('ivory compasses')]);
  const answer = (call: Call | undefined) => ({ status: call?.status, notes: call?.result?.notes, entries: call?.result?.entries, refused: call?.result?.refused });
  expect({ unsettled, byNote: answer(byNote), byRecord: answer(byRecord), still: texts(still) })
    .toEqual({ unsettled: 0, byNote: { status: 200, notes: 0, entries: 0, refused: 1 }, byRecord: { status: 200, notes: 0, entries: 0, refused: 1 }, still: ['The fixture keeps ivory compasses.'] });
}, 240000);

it('W-REPLACE after a correction only the new words are found', async () => {
  const bot = await make('Door fixture replace');
  const [saved, before] = await run(bot, [save('The fixture keeps olive ladders.', 'door-replace-1'), find('ladders')]);
  const [fixed, after] = await run(bot, [save('The fixture keeps silver ladders.', 'door-replace-2', saved?.result?.noteId ?? 'none'), find('ladders')]);
  expect({ unsettled, before: texts(before), fix: fixed?.status, after: texts(after) })
    .toEqual({ unsettled: 0, before: ['The fixture keeps olive ladders.'], fix: 200, after: ['The fixture keeps silver ladders.'] });
}, 240000);

it("W-FORGET a forget in the owner's own turn removes the note, its index row and its words from the file", async () => {
  const bot = await make('Door fixture forget', 'no-limits', 'memcoreseen');
  const [saved, before] = await run(bot, [save('The fixture keeps maroon thimbles.', 'door-forget'), find('maroon thimbles')]);
  const inFileBefore = coreBytes().includes('maroon thimbles');
  const [gone, after] = await run(bot, [{ route: FORGET, body: { noteIds: [saved?.result?.noteId ?? 'none'] } }, find('maroon thimbles')]);
  expect({ unsettled, before: texts(before), inFileBefore, status: gone?.status, notes: gone?.result?.notes, entries: gone?.result?.entries, refused: gone?.result?.refused, stored: gone?.result?.stored, done: gone?.result?.done, pending: gone?.result?.pending, after: texts(after), inFileAfter: coreBytes().includes('maroon thimbles') })
    .toEqual({ unsettled: 0, before: ['The fixture keeps maroon thimbles.'], inFileBefore: true, status: 200, notes: 1, entries: 1, refused: 0, stored: true, done: false, pending: ['engine-sessions', 'legacy-copy'], after: [], inFileAfter: false });
}, 240000);
}

// W-ROOM, W-ASK and W-ASK-CHAT were rewritten by lane q1025-memraw-cutover for MAIN-RULING 2026-11-30T10:29Z D4 ("every save, in every place,
// goes to the new core; a held save lands on approval; no old-store writes"): a save the old path held is now HELD in the new core (a `held` row,
// never loaded or recalled) and the old store gets no row. Before D4 these rows asserted the opposite (the old path answered).
/** Rows of the OLD store (messages.db memory_records) that hold these words: D4 says a save writes none. */
function oldRows(words: string): number {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return Number(db.prepare('SELECT count(*) AS n FROM memory_records WHERE instr(text, ?) > 0').get(words)?.n ?? -1); } finally { db.close(); }
}
if (group === 'Turns') {
it("W-ROOM a room turn reads no owner-only note, holds its save in the new core for the owner (no old-store row) and cannot forget", async () => {
  const bot = await make('Door fixture room');
  const room = (await api('POST', '/api/groups', { name: 'Door room', memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } })).body.group as { id: string };
  const [direct] = await run(bot, [save('The fixture keeps indigo saddles.', 'door-room')]);
  // in the room: look for the owner-only note, save with the SAME key, look again, try to forget the owner-only note
  const [before, saved, after, forgot] = await run(bot, [find('saddles'), save('The room keeps bronze saddles.', 'door-room'), find('saddles'),
    { route: FORGET, body: { noteIds: [direct?.result?.noteId ?? 'none'] } }], room.id);
  const [alone] = await run(bot, [find('saddles')]);
  const file = coreBytes();
  expect({ unsettled, direct: direct?.result?.place, before: before?.status, beforeTexts: texts(before), roomSavePlace: saved?.result?.place, roomPending: saved?.result?.pendingReview, roomSaved: saved?.result?.saved, after: texts(after), inFile: [file.includes('indigo saddles'), file.includes('bronze saddles')],
    oldStore: oldRows('bronze saddles'), forget: forgot?.status, forgetError: forgot?.result?.error, alone: texts(alone) })
    .toEqual({ unsettled: 0, direct: `direct:${bot.id}`, before: 200, beforeTexts: [], roomSavePlace: `room:${room.id}`, roomPending: true, roomSaved: false, after: [], inFile: [true, true],
      oldStore: 0, forget: 403, forgetError: 'MEMORY_FORGET_OWNER_ONLY', alone: ['The fixture keeps indigo saddles.'] });
}, 240000);

it('W-RETRY a save sent again with the same key is the note it already wrote; the same key with other words is refused and writes nothing', async () => {
  const bot = await make('Door fixture retry');
  const [first, second, other, found, foundOther] = await run(bot, [save('The fixture keeps pewter kites.', 'door-retry'), save('The fixture keeps pewter kites.', 'door-retry'),
    save('The fixture keeps scarlet kites.', 'door-retry'), find('pewter kites'), find('scarlet')]);
  expect({ unsettled, first: first?.status, same: Boolean(first?.result?.noteId) && first?.result?.noteId === second?.result?.noteId, other: other?.status, texts: texts(found), otherTexts: texts(foundOther), inFile: coreBytes().includes('scarlet kites') })
    .toEqual({ unsettled: 0, first: 200, same: true, other: 409, texts: ['The fixture keeps pewter kites.'], otherTexts: [], inFile: false });
}, 240000);

it('W-ASK a save by a bot below No limits is held in the new core for the owner: no note, not recalled, no old-store row', async () => {
  const ask = await make('Door fixture ask', 'ask'), free = await make('Door fixture ask control');
  const level = (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === ask.id);
  const [held, heldFind] = await run(ask, [save('The fixture keeps umber ferries.', 'door-ask'), find('umber')]);
  const [control] = await run(free, [save('The fixture keeps umber barges.', 'door-ask')]);
  const file = coreBytes();
  expect({ unsettled, lowerNoLimits: level?.noLimits === true, askPlace: held?.result?.place, askPending: held?.result?.pendingReview, askHeld: typeof held?.result?.heldId, askFind: heldFind?.status, askTexts: texts(heldFind), control: control?.result?.place, inFile: [file.includes('umber barges'), file.includes('umber ferries')], oldStore: oldRows('umber ferries') })
    .toEqual({ unsettled: 0, lowerNoLimits: false, askPlace: `direct:${ask.id}`, askPending: true, askHeld: 'string', askFind: 200, askTexts: [], control: `direct:${free.id}`, inFile: [true, true], oldStore: 0 });
}, 240000);

// Rows added after the FABLE and OPUS reviews of 4c8aff8b11.

it('W-ASK-CHAT a chat set to Ask on a No limits bot holds its save in the new core for the owner: no note, not recalled, no old-store row', async () => {
  // both bots run the engine kind Murage sees in full: their turns start clean, so no earlier gate answers for the memory route
  const bot = await make('Door fixture ask chat', 'no-limits', 'memcoreseen'), free = await make('Door fixture ask chat control', 'no-limits', 'memcoreseen');
  // the bot stays at No limits; only its second chat is set to Ask
  const chat = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Door ask chat' })).body.task as { threadId: string };
  const lowered = await api('PATCH', `/api/bots/${bot.id}/tasks/${chat?.threadId}`, { noLimits: false, fullAccess: false, autoApprove: false });
  const botLevel = (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id);
  const line = 'Please remember that the fixture keeps jade trolleys.';
  const body = (text: string, idempotencyKey: string) => ({ text, calledAt: called(), evidence: [{ quote: 'the fixture keeps jade trolleys' }], idempotencyKey });
  const [held, heldFind] = await run({ id: bot.id, threadId: chat?.threadId }, [{ route: SAVE, body: body('The fixture keeps jade trolleys.', 'door-ask-chat') }, find('jade trolleys')], undefined, line);
  // the same bot's own chat (still No limits) and a second No limits bot save through the new core, with the same cited words
  const [own, ownFind] = await run(bot, [{ route: SAVE, body: body('The fixture keeps jade trolleys in the depot.', 'door-ask-own') }, find('jade trolleys')], undefined, line);
  const [control] = await run(free, [{ route: SAVE, body: body('The fixture keeps jade trolleys.', 'door-ask-chat') }], undefined, line);
  expect({ unsettled, lowered: lowered.status, botNoLimits: botLevel?.noLimits === true, chatStatus: held?.status, chatPlace: held?.result?.place, chatSaved: held?.result?.saved, chatHeld: typeof held?.result?.heldId, chatState: held?.result?.state, chatPending: held?.result?.pendingReview, chatTexts: texts(heldFind),
    own: own?.result?.place, ownTexts: texts(ownFind), ownOutside: (ownFind?.result?.hits ?? []).map((hit: any) => hit.outsideDerived), control: control?.result?.place, oldStore: oldRows('The fixture keeps jade trolleys.') })
    .toEqual({ unsettled: 0, lowered: 200, botNoLimits: true, chatStatus: 200, chatPlace: `direct:${bot.id}`, chatSaved: false, chatHeld: 'string', chatState: 'candidate', chatPending: true, chatTexts: [],
      own: `direct:${bot.id}`, ownTexts: ['The fixture keeps jade trolleys in the depot.'], ownOutside: [undefined], control: `direct:${free.id}`, oldStore: 0 });
}, 240000);

it('W-D4-APPROVE a held save lands in the new core on the owner\'s approval; a declined one and one whose words were forgotten never do', async () => {
  const ask = await make('Door fixture approve', 'ask');
  const [kept, declined, forgotten, before] = await run(ask, [save('The fixture keeps saffron ladles.', 'door-d4-kept'), save('The fixture keeps teal ladles.', 'door-d4-declined'),
    save('The fixture keeps violet ladles.', 'door-d4-forgotten'), find('ladles')]);
  const act = (body: object) => api('POST', '/api/memory/action', body);
  const waiting = async () => (((await act({ action: 'notes-list', botId: ask.id })).body.waiting ?? []) as any[]).map(row => String(row.text)).sort();
  const listedBefore = await waiting();
  const approved = await act({ action: 'held-approve', heldIds: [kept?.result?.heldId ?? 'none'] });
  const refusedDecline = await act({ action: 'held-decline', heldIds: [declined?.result?.heldId ?? 'none'] });
  const phrase = await act({ action: 'notes-forget', phrase: 'violet ladles', idempotencyKey: `${Date.now()}-door-d4-phrase` });
  const late = await act({ action: 'held-approve', heldIds: [declined?.result?.heldId ?? 'none', forgotten?.result?.heldId ?? 'none'] });
  const [after, retry] = await run(ask, [find('ladles'), save('The fixture keeps saffron ladles.', 'door-d4-kept')]);
  expect({ unsettled, held: [kept, declined, forgotten].map(call => call?.result?.pendingReview), before: texts(before), listedBefore, approved: approved.body.results?.[0]?.noteId?.startsWith('n_'),
    declined: refusedDecline.body.results?.[0]?.declined, phrase: phrase.status, late: (late.body.results ?? []).map((row: any) => row.error), after: texts(after), retry: [retry?.result?.saved, retry?.result?.noteId === approved.body.results?.[0]?.noteId],
    listedAfter: await waiting(), oldStore: oldRows('ladles') })
    .toEqual({ unsettled: 0, held: [true, true, true], before: [], listedBefore: ['The fixture keeps saffron ladles.', 'The fixture keeps teal ladles.', 'The fixture keeps violet ladles.'], approved: true,
      declined: true, phrase: 200, late: ['MEMORY_HELD_UNKNOWN', 'MEMORY_HELD_UNKNOWN'], after: ['The fixture keeps saffron ladles.'], retry: [true, true], listedAfter: [], oldStore: 0 });
}, 240000);

// r22 (DESIGN-FORGETONE-1026 section 3, one matcher; q1025-memraw-forget): the chat rewrite (D2) matches as memory/forget-match.ts does, the
// matcher memory_forget({words}) uses for the old store and the notebook: whole word, any case, any Unicode form. "José" takes an upper-case
// NFD "JOSÉ"; "Sam" takes "sam's" and never "same". Entry: the owner's Settings forget on the booted server (C2). Base 4bc79586e9 matched
// the exact phrase (instr), so the upper-case NFD line kept its words and "Sam" took nothing.
// Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9 and ADDENDUM 3 item 1 (MAIN-RULING :34511/:34571): the chat is
// never rewritten, so the one matcher is proven on what the Forget records: a matched line is left out of the next engine input whole, an
// unmatched line is still handed. One line per match (a recorded line goes whole), on an engine that keeps its session (the replay is the input).
it('W4-ONE-MATCHER-CHAT a Settings forget of "José" and of "Sam" leaves the chat byte-identical and takes the lines with "JOSÉ" (NFD) and "sam\'s" out of the next engine input, while the line with "same" is still handed', async () => {
  const bot = await make('Door fixture one matcher', 'no-limits', 'memcorekept');
  const lines = [`Door turn ${++turn}. The fixture met JOSE\u0301 at the tangerine kiosk.`, `Door turn ${++turn}. The fixture met sam's sister at the walnut kiosk.`, `Door turn ${++turn}. The fixture met the same courier at the pewter kiosk.`];
  for (const line of lines) await run(bot, [], undefined, line);
  const held = await keptTurn(bot), seenBefore = await chatTexts(bot);
  const act = (phrase: string) => api('POST', '/api/memory/action', { action: 'notes-forget', phrase, idempotencyKey: `${Date.now()}-door-one-matcher-${phrase.length}` });
  const status = [(await act('José')).status, (await act('Sam')).status];
  const seen = await chatTexts(bot), after = await keptTurn(bot);
  expect({ unsettled, status, unchanged: seen.join('\n') === seenBefore.join('\n'), kept: lines.map(line => seen.includes(line)),
    resumed: [held.resumed, after.resumed], handed: ['tangerine kiosk', 'walnut kiosk', 'pewter kiosk'].map(words => after.has(words)) })
    .toEqual({ unsettled: 0, status: [200, 200], unchanged: true, kept: [true, true, true], resumed: [true, false], handed: [false, false, true] });
}, 240000);

it('W-ATOMIC a correction whose index write fails leaves the old note found and writes nothing; the same correction sent again is then the only one found', async () => {
  const bot = await make('Door fixture atomic');
  const [saved, before] = await run(bot, [save('The fixture keeps amber gondolas.', 'door-atomic'), find('gondolas')]);
  // the index row of the corrected words cannot be written (the file refuses that one insert); the correction carries no key
  coreExec("CREATE TRIGGER door_fixture_fault BEFORE INSERT ON entries WHEN NEW.text LIKE '%cobalt' || ' gondolas%' BEGIN SELECT RAISE(ABORT,'fixture index fault'); END");
  const fix = { route: SAVE, body: { text: 'The fixture keeps cobalt gondolas.', calledAt: called(), replaces: saved?.result?.noteId ?? 'none' } };
  const [failed, during] = await run(bot, [fix, find('gondolas')]);
  const noteRowsAfterFault = coreBytes().includes('cobalt gondolas');
  coreExec('DROP TRIGGER door_fixture_fault');
  const [again, after] = await run(bot, [fix, find('gondolas')]);
  expect({ unsettled, before: texts(before), failedOk: failed?.status === 200, during: texts(during), noteRowsAfterFault, again: again?.status, after: texts(after) })
    .toEqual({ unsettled: 0, before: ['The fixture keeps amber gondolas.'], failedOk: false, during: ['The fixture keeps amber gondolas.'], noteRowsAfterFault: false, again: 200, after: ['The fixture keeps cobalt gondolas.'] });
}, 240000);

it('W-SECRET a secret value in a saved note is masked before it is stored: the search answer and the file never hold it', async () => {
  const bot = await make('Door fixture secret');
  const value = 'q7'.repeat(8), words = `The fixture vermilion gate opens with ${['pass', 'word'].join('')}=${value} today.`;
  const [saved, found] = await run(bot, [save(words, 'door-secret'), find('vermilion gate')]);
  const hit = texts(found)[0] ?? '';
  expect({ unsettled, save: saved?.status, hits: texts(found).length, kept: hit.includes('vermilion gate opens'), inAnswer: hit.includes(value), inFile: coreBytes().includes(value) })
    .toEqual({ unsettled: 0, save: 200, hits: 1, kept: true, inAnswer: false, inFile: false });
}, 240000);

it('W-OUTSIDE a note saved on a turn that read outside content is kept as outside-derived, and its hit says so', async () => {
  // this fixture's engine is one Murage does not see in full, so each of its turns is marked as having read outside content at its start
  const bot = await make('Door fixture outside');
  const [saved, found] = await run(bot, [save('The fixture keeps russet beacons.', 'door-outside'), find('russet beacons')]);
  expect({ unsettled, save: saved?.status, texts: texts(found), outside: (found?.result?.hits ?? []).map((hit: any) => hit.outsideDerived) })
    .toEqual({ unsettled: 0, save: 200, texts: ['The fixture keeps russet beacons.'], outside: [true] });
}, 240000);

it('W-HELD-RETRY a held save is still held, never written, when its key is sent again after the chat is raised to No limits; a new key then saves', async () => {
  const bot = await make('Door fixture held retry', 'no-limits', 'memcoreseen');
  const chat = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Door held retry chat' })).body.task as { threadId: string };
  const lowered = await api('PATCH', `/api/bots/${bot.id}/tasks/${chat?.threadId}`, { noLimits: false, fullAccess: false, autoApprove: false });
  const there = { id: bot.id, threadId: chat?.threadId }, line = 'Please remember that the fixture keeps ochre pulleys.';
  const body = (text: string, idempotencyKey: string) => ({ text, calledAt: called(), evidence: [{ quote: 'the fixture keeps ochre pulleys' }], idempotencyKey });
  const [held] = await run(there, [{ route: SAVE, body: body('The fixture keeps ochre pulleys.', 'door-held') }], undefined, line);
  // the owner raises this chat back to No limits; the engine then sends the held save again, and one more under a new key
  const raised = await api('PATCH', `/api/bots/${bot.id}/tasks/${chat?.threadId}`, { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeFullAccess: true, acknowledgeNoLimits: true });
  const [again, againFind, fresh] = await run(there, [{ route: SAVE, body: body('The fixture keeps ochre pulleys.', 'door-held') }, find('ochre pulleys'),
    { route: SAVE, body: body('The fixture keeps ochre pulleys in the loft.', 'door-held-new') }], undefined, line);
  const file = coreBytes();
  expect({ unsettled, levels: [lowered.status, raised.status], held: [held?.status, held?.result?.place, held?.result?.state, held?.result?.pendingReview],
    again: [again?.result?.place, again?.result?.saved, again?.result?.noteId, again?.result?.heldId === held?.result?.heldId && typeof held?.result?.heldId === 'string'], againTexts: texts(againFind),
    fresh: fresh?.result?.place, inFile: [file.includes('ochre pulleys in the loft.'), file.includes('The fixture keeps ochre pulleys.')], oldStore: oldRows('The fixture keeps ochre pulleys.') })
    .toEqual({ unsettled: 0, levels: [200, 200], held: [200, `direct:${bot.id}`, 'candidate', true],
      again: [`direct:${bot.id}`, false, undefined, true], againTexts: [],
      fresh: `direct:${bot.id}`, inFile: [true, true], oldStore: 0 });
}, 240000);
}

// Rows added after the FABLE, OPUS and ASTRA reviews of 7a4f4f9f53 (the mail checks of the save gate, the reading-turn mark).
// The mail service of this server: an in-memory mail store and one fixture letter, answered in the server process (no network).
// A bot reads it through the shipped email tool route (/api/internal/email/email_read), which is what marks its turn as carrying mail.
const MAIL_WORDS = 'the fixture keeps plum ferries';
const MAIL_FIXTURE = `(await import(${JSON.stringify(new URL('./testing/email-store-preload.mjs', import.meta.url).href)})).installMemoryEmailStore();
    process.env.MURAGE_EMAIL_SECRETS = JSON.stringify({owner:{token:'owner-fixture',keyId:'owner-fixture'}});
    { const json = (status, body) => new Response(JSON.stringify(body), {status, headers:{'content-type':'application/json'}}), realFetch = globalThis.fetch;
      const mail = {id:'msg',thread_id:'mail-thread',direction:'inbound',from:'sender@example.test',subject:'Fixture letter',text:'A letter says ${MAIL_WORDS}.',sender_authenticated:false,blocked:false,held_for_owner:false,injection_scan:{status:'complete',verdict:'clear'}};
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input)); if (url.protocol !== 'https:') return realFetch(input, init);
        const method = String(init?.method ?? 'GET').toUpperCase(), p = url.pathname;
        if (!/(^|\\.)fluxrouter\\.ai$/.test(url.hostname)) throw Error('External network refused by the mail fixture');
        if (p === '/v1/email/capabilities') return json(200, {enabled:true,available:true,account_state:'active',terms_version:'v1',limits:{max_inboxes:5}});
        if (method === 'POST' && p === '/api/desktop/bot-keys') return json(201, {key:'bot-fixture',key_id:'key-bot-fixture'});
        if (method === 'POST' && p === '/v1/email/inboxes') { const body = JSON.parse(String(init.body)); return json(201, {id:'inbox-' + body.bot_id,bot_id:body.bot_id,address:'fixture-' + String(body.bot_id).slice(0,8) + '@murage.email',state:'active',send_policy:'ask'}); }
        if (method === 'GET' && p.startsWith('/v1/email/inboxes/inbox-') && p.split('/').length === 5) return json(200, {id:p.split('/')[4],address:'fixture-' + p.split('/')[4].slice(6,14) + '@murage.email',state:'active',send_policy:'ask'});
        if (method === 'GET' && p.endsWith('/messages')) return json(200, {data:[mail]});
        if (method === 'GET' && p.endsWith('/messages/msg')) return json(200, mail);
        if (method === 'GET' && p.endsWith('/threads/mail-thread')) return json(200, {messages:[mail]});
        if (method === 'GET' && p.endsWith('/approvals')) return json(200, {data:[]});
        return json(404, {error:'not_found'});
      }; }`;

/** A No limits bot on the engine whose turns start clean, with its own mailbox on the fixture mail service. */
async function mailBot(name: string): Promise<Bot & { mailbox: number }> {
  await expect.poll(async () => (await api('GET', '/api/email/status?refresh=1')).status, { timeout: 30000 }).toBe(200);
  const bot = await make(name, 'no-limits', 'memcoreseen');
  return { ...bot, mailbox: (await api('POST', `/api/email/bots/${bot.id}/setup`, { username: 'fixture', displayName: 'Fixture' })).status };
}
const readMail = { mail: 'email_read', body: { message_id: 'msg' } } as unknown as { route: string; body: unknown };
const say = (text: string) => ({ say: text }) as unknown as { route: string; body: unknown };
const rowsOf = async (bot: Bot) => ((await api('GET', '/api/bots')).body.bots.find((entry: any) => entry.id === bot.id)?.messages ?? []) as Array<{ id: string; text?: string; externalContent?: string }>;
// D4 (lane q1025-memraw-cutover): a save these rows used to see answered by the old path is now held in the new core (`heldId`, not saved).
const heldPath = (call: Call | undefined) => [call?.status, call?.result?.place, call?.result?.saved, typeof call?.result?.heldId, call?.result?.pendingReview];

if (group === 'Turns') {
it('W-MAIL-TURN a save made after the turn read mail is held in the new core for the owner (no note, not recalled); the save before the read is saved', async () => {
  const bot = await mailBot('Door fixture mail turn');
  const line = `Please remember that ${MAIL_WORDS}.`;
  const body = (text: string, idempotencyKey: string) => ({ text, calledAt: called(), evidence: [{ quote: MAIL_WORDS }], idempotencyKey });
  // one turn, one chat, the same cited words: a save, then the bot reads the letter through its email tool, then a second save
  const [before, read, after, found] = await run(bot, [{ route: SAVE, body: body('The fixture keeps plum ferries in the shed.', 'door-mail-before') }, readMail,
    { route: SAVE, body: body('The fixture keeps plum ferries.', 'door-mail-after') }, find('plum ferries'), say('I read the letter.')], undefined, line);
  const file = coreBytes(), reply = (await rowsOf(bot)).find(row => row.text === 'I read the letter.');
  expect({ unsettled, mailbox: bot.mailbox, before: before?.result?.place, read: read?.status, letter: String(read?.result?.text ?? '').includes(`A letter says ${MAIL_WORDS}.`), replyMark: reply?.externalContent,
    after: heldPath(after), texts: texts(found), inFile: [file.includes('plum ferries in the shed.'), file.includes('The fixture keeps plum ferries.')], oldStore: oldRows('The fixture keeps plum ferries.') })
    .toEqual({ unsettled: 0, mailbox: 200, before: `direct:${bot.id}`, read: 200, letter: true, replyMark: 'email',
      after: [200, `direct:${bot.id}`, false, 'string', true], texts: ['The fixture keeps plum ferries in the shed.'], inFile: [true, true], oldStore: 0 });
}, 240000);

it('W-MAIL-CITED a save that cites words written after a mail read is held in the new core, on a turn that carries no mail itself; a save citing the owner there is saved', async () => {
  const bot = await mailBot('Door fixture mail cited');
  // the first chat: the bot reads the letter and answers; its answer is a row written after reading mail
  const [read] = await run(bot, [readMail, say('The letter says the fixture keeps mauve ferries at noon.')], undefined, 'Please read the letter.');
  const reply = (await rowsOf(bot)).find(row => String(row.text ?? '').includes('mauve ferries at noon'));
  // a second chat of the same bot: its turn reads no mail, and the owner's line there shares no word with the letter (words that
  // match would bring the bot's answer into the prompt, and the turn would carry mail itself); one save cites the bot's answer above,
  // the other the owner's line of this chat
  const chat = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Door mail second chat' })).body.task as { threadId: string };
  const [cited, own, found, foundCited] = await run({ id: bot.id, threadId: chat?.threadId }, [
    { route: SAVE, body: { text: 'The fixture keeps mauve ferries at noon.', calledAt: called(), evidence: [{ quote: 'the fixture keeps mauve ferries at noon', messageId: reply?.id }], idempotencyKey: 'door-mail-cited' } },
    { route: SAVE, body: { text: 'Our depot opens at dusk.', calledAt: called(), evidence: [{ quote: 'our depot opens at dusk' }], idempotencyKey: 'door-mail-own' } }, find('depot'), find('mauve ferries')],
    undefined, 'Kindly remember: our depot opens at dusk.');
  const file = coreBytes();
  expect({ unsettled, mailbox: bot.mailbox, read: read?.status, replyMark: reply?.externalContent, cited: heldPath(cited), own: own?.result?.place, texts: [texts(found), texts(foundCited)],
    inFile: [file.includes('Our depot opens at dusk.'), file.includes('mauve ferries at noon.')], oldStore: oldRows('The fixture keeps mauve ferries at noon.') })
    .toEqual({ unsettled: 0, mailbox: 200, read: 200, replyMark: 'email', cited: [200, `direct:${bot.id}`, false, 'string', true], own: `direct:${bot.id}`, texts: [['Our depot opens at dusk.'], []],
      inFile: [true, true], oldStore: 0 });
}, 240000);
}

// Rows added by r9: the turn render door (server/index.ts direct dispatch -> memory/routes.ts memcoreTurnNotes -> memcore/door.ts
// memcorePinnedBlock). `prompt` is the text the engine was handed for that turn, written down by the fixture engine itself.
const HEADING = 'Saved notes (you were asked to keep these; newest first):';
/** One owner line; the engine makes the plan's calls. Answers the prompt text that turn's engine was handed, and the calls. */
async function turnOf(bot: Bot, plan: Array<{ route: string; body: unknown }> = []): Promise<{ prompt: string; calls: Call[] }> {
  const before = results().length, calls = await run(bot, plan);
  return { prompt: results()[before]?.prompt ?? '', calls };
}

if (group === 'Turns') {
it('W-D4-REMEMBER a line the owner keeps in Settings is a workspace note of the new core: every bot\'s owner turn has it, a room turn does not, the old store gets no row, the same request again writes no second note', async () => {
  const bot = await make('Door fixture remember', 'no-limits', 'memcoreseen'), other = await make('Door fixture remember other', 'no-limits', 'memcoreseen');
  const room = (await api('POST', '/api/groups', { name: 'Door remember room', memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } })).body.group as { id: string };
  const keep = { action: 'remember', actionId: 'door-d4-remember', text: 'The fixture keeps cerise kayaks.' };
  const kept = await api('POST', '/api/memory/action', keep), again = await api('POST', '/api/memory/action', keep);
  const mine = await turnOf(bot, [find('cerise kayaks')]), theirs = await turnOf(other, [find('cerise kayaks')]);
  const before = results().length;
  const [inRoom] = await run(bot, [find('cerise kayaks')], room.id);
  const roomPrompt = results()[before]?.prompt ?? '';
  const listed = (((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body.notes ?? []) as any[]).filter(note => note.text === keep.text).map(note => note.place);
  // the note is for every bot of this server: forget it before the next row runs (its owner turns would carry it)
  const cleared = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [kept.body.note?.noteId ?? 'n_000000000000'] })).body.notes;
  expect({ unsettled, cleared, kept: [kept.status, kept.body.note?.place], same: again.body.note?.noteId === kept.body.note?.noteId && typeof kept.body.note?.noteId === 'string',
    prompts: [mine.prompt.includes(keep.text), theirs.prompt.includes(keep.text), roomPrompt.includes('cerise kayaks')], found: [texts(mine.calls[0]), texts(theirs.calls[0]), texts(inRoom)], listed, oldStore: oldRows(keep.text) })
    .toEqual({ unsettled: 0, cleared: 1, kept: [200, 'workspace'], same: true, prompts: [true, true, false], found: [[keep.text], [keep.text], []], listed: ['workspace'], oldStore: 0 });
}, 240000);

// ASTRA n4:11866 on e7932e140f: the forget removes the note row, so the same Settings request sent again (a client that lost the answer)
// found no note under its key and wrote the forgotten words back. Entered through POST /api/memory/action (index.ts memoryOwnerRoute ->
// settings.ts remember -> door.ts memcoreRemember); the forget is the owner's notes-forget on the same route.
it('W-D4-REMEMBER-FORGOTTEN a Settings line the owner forgot is not written back when the same request is sent again; a new request with the same words is kept', async () => {
  const bot = await make('Door fixture remember forgotten', 'no-limits', 'memcoreseen');
  const keep = { action: 'remember', actionId: 'door-d4-remember-gone', text: 'The fixture keeps saffron canoes.' };
  const listed = async () => (((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body.notes ?? []) as any[]).filter(note => note.text === keep.text).length;
  const kept = await api('POST', '/api/memory/action', keep);
  const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [kept.body.note?.noteId ?? 'n_000000000000'] })).body.notes;
  const replay = await api('POST', '/api/memory/action', keep);
  const afterReplay = await listed(), turn = await turnOf(bot, [find('saffron canoes')]);
  const fresh = await api('POST', '/api/memory/action', { ...keep, actionId: 'door-d4-remember-new' }), afterFresh = await listed();
  // the note is for every bot of this server: forget the new one before the next row runs
  const cleared = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [fresh.body.note?.noteId ?? 'n_000000000000'] })).body.notes;
  expect({ kept: kept.status, forgot, replay: [replay.status, replay.body.error, replay.body.note?.noteId], afterReplay, prompt: turn.prompt.includes('saffron canoes'), found: texts(turn.calls[0]) })
    .toEqual({ kept: 200, forgot: 1, replay: [409, 'MEMORY_REMEMBER_FORGOTTEN', undefined], afterReplay: 0, prompt: false, found: [] });
  expect({ fresh: [fresh.status, fresh.body.note?.place], afterFresh, cleared, unsettled }).toEqual({ fresh: [200, 'workspace'], afterFresh: 1, cleared: 1, unsettled: 0 });
}, 240000);

// ASTRA r17 precheck on 1b99ac94d8: a second request with the same words is answered with the first request's note (`duplicate`) and wrote
// nothing under its own key, so after that note was forgotten the second request sent again found nothing and wrote the words back.
it('W-D4-REMEMBER-FORGOTTEN-DUP a second Settings request answered with the first one\'s note is not written back once that note was forgotten', async () => {
  const bot = await make('Door fixture remember duplicate', 'no-limits', 'memcoreseen');
  const first = { action: 'remember', actionId: 'door-d4-dup-first', text: 'The fixture keeps umber rafts.' }, second = { ...first, actionId: 'door-d4-dup-second' };
  const listed = async () => (((await api('POST', '/api/memory/action', { action: 'notes-list', limit: 200 })).body.notes ?? []) as any[]).filter(note => note.text === first.text).length;
  const kept = await api('POST', '/api/memory/action', first), dup = await api('POST', '/api/memory/action', second), dupAgain = await api('POST', '/api/memory/action', second);
  const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [kept.body.note?.noteId ?? 'n_000000000000'] })).body.notes;
  const replay = await api('POST', '/api/memory/action', second);
  const afterReplay = await listed(), turn = await turnOf(bot, [find('umber rafts')]);
  // clean up for the next row if the words did come back
  if (replay.body.note?.noteId) await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [replay.body.note.noteId] });
  expect({ kept: kept.status, dup: [dup.status, dup.body.duplicate, dup.body.note?.noteId === kept.body.note?.noteId], dupAgain: [dupAgain.status, dupAgain.body.note?.noteId === kept.body.note?.noteId], forgot,
    replay: [replay.status, replay.body.error, replay.body.note?.noteId], afterReplay, prompt: turn.prompt.includes('umber rafts'), found: texts(turn.calls[0]), unsettled })
    .toEqual({ kept: 200, dup: [200, true, true], dupAgain: [200, true], forgot: 1, replay: [409, 'MEMORY_REMEMBER_FORGOTTEN', undefined], afterReplay: 0, prompt: false, found: [], unsettled: 0 });
}, 240000);

it('W-D4-LEGACY with the new core on, the owner actions that would keep, correct or promote an old-store item are refused before any write (409 MEMORY_MOVED_TO_CORE)', async () => {
  const asks = [{ action: 'approve', id: 'door-legacy-item', version: 1 }, { action: 'correct', id: 'door-legacy-item', version: 1, text: 'The fixture keeps khaki rafts.' },
    { action: 'promote', id: 'door-legacy-item', version: 1, scopeId: 'door-legacy-scope' }, { action: 'review-edit', actionId: 'door-legacy-edit', id: 'door-legacy-item', version: 1, text: 'The fixture keeps khaki rafts.' },
    { action: 'restore-archive', id: 'door-legacy-item', version: 1 }];
  const answers = await Promise.all(asks.map(async body => { const answer = await api('POST', '/api/memory/action', body); return [answer.status, answer.body.code ?? String(answer.body.error ?? '').split(':')[0]]; }));
  expect({ answers, oldStore: oldRows('khaki rafts') }).toEqual({ answers: asks.map(() => [409, 'MEMORY_MOVED_TO_CORE']), oldStore: 0 });
}, 60000);

/** The old store as a 1.0.24 install left it (lane q1025-memraw-cutover r3): a learned change that replaced an earlier item, a waiting item and an
 * archived item, written into the server's own messages.db before the owner acts. ASTRA :13854 (r44): the values are ones a real store holds
 * (audience a JSON array, an assertion the memory schema knows); with '{}' and 'observed' every later start of this file set memory aside
 * (INVALID_MEMORY_JSON_SHAPE), so no later turn had a memory mount and no in-turn forget ran (C1-BACKUP-RESTORE forgot:false). */
function seedLegacy(): void {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  try {
    db.exec('PRAGMA busy_timeout=10000');
    const now = Date.now(), record = db.prepare("INSERT OR IGNORE INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,valid_to,supersedes_id,created_at) VALUES(?,1,'door-legacy-scope','fact',?,'assistant-inference',?,0,?,?,NULL,?)");
    db.prepare("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('door-legacy-scope','bot','door-legacy-bot','[]',0)").run();
    record.run('door-legacy-prior', 'The fixture kept vermilion oars.', 'superseded', now - 2000, now - 1000, now - 2000);
    record.run('door-legacy-learned', 'The fixture keeps saffron oars.', 'active', now - 1000, null, now - 1000);
    record.run('door-legacy-item', 'The fixture keeps khaki canoes.', 'candidate', now - 1000, null, now - 1000);
    record.run('door-legacy-archived', 'The fixture kept olive canoes.', 'archived', now - 3000, null, now - 3000);
    db.prepare("INSERT OR IGNORE INTO memory_learning_events(id,scope_id,kind,record_id,record_version,prior_id,prior_version,detail,created_at) VALUES('door-legacy-event','door-legacy-scope','superseded','door-legacy-learned',1,'door-legacy-prior',1,'{}',?)").run(now - 1000);
  } finally { db.close(); }
}
const legacyStates = () => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try {
    return { ...Object.fromEntries(db.prepare("SELECT id,state,owner_pinned FROM memory_records WHERE id LIKE 'door-legacy-%' ORDER BY id").all().map((row: any) => [row.id, `${row.state}${row.owner_pinned ? '+pinned' : ''}`])),
      undone: ((event: any) => event ? event.undone_at : 'missing')(db.prepare("SELECT undone_at FROM memory_learning_events WHERE id='door-legacy-event'").get()),
      lessons: Number(db.prepare("SELECT count(*) AS n FROM memory_lessons WHERE instr(text,'teal paddles')>0").get()?.n ?? -1) };
  } finally { db.close(); }
};
it('W-D4-LEGACY-SEEDED with the new core on, no owner action brings an old-store item back or makes a new one: undoing a learned change, keeping, approving, correcting, restoring, pinning or adding a lesson is refused (409) and the seeded old rows keep their states; reads and take-away actions still run', async () => {
  seedLegacy();
  const bot = await make('Door fixture legacy');
  const before = legacyStates();
  // SITES.md r3: one row per refused class, each driven through the owner route with a body the old code would have run
  const refused: Array<Record<string, unknown>> = [
    { action: 'learning-undo', eventId: 'door-legacy-event' }, { action: 'learning-keep', eventId: 'door-legacy-event' },
    { action: 'review-keep', actionId: 'door-legacy-keep', id: 'door-legacy-item', version: 1 }, { action: 'approve', id: 'door-legacy-item', version: 1 },
    { action: 'correct', id: 'door-legacy-learned', version: 1, text: 'The fixture keeps teal oars.' }, { action: 'restore-archive', id: 'door-legacy-archived', version: 1 },
    { action: 'pin', id: 'door-legacy-learned', version: 1, pinned: true }, { action: 'door-no-such-action' }];
  const answers = [];
  for (const body of refused) { const answer = await api('POST', '/api/memory/action', body); answers.push([body.action, answer.status, answer.body.code ?? String(answer.body.error ?? '').split(':')[0]]); }
  const lessonsBefore = await api('GET', `/api/bots/${bot.id}/lessons`);
  const lesson = await fetch(`${fixture.info.url}/api/bots/${bot.id}/lessons`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'door-lesson-once' },
    body: JSON.stringify({ expectedRevision: lessonsBefore.body.revision ?? 0, text: 'Bring teal paddles.' }) });
  const after = legacyStates();
  // allowed: a read, the unpin direction of pin, and the lessons list
  const controls = [(await api('POST', '/api/memory/action', { action: 'learning-history' })).status, (await api('POST', '/api/memory/action', { action: 'pin', id: 'door-legacy-learned', version: 1, pinned: false })).status, lessonsBefore.status];
  expect({ before, after }).toEqual({ before: { 'door-legacy-archived': 'archived', 'door-legacy-item': 'candidate', 'door-legacy-learned': 'active', 'door-legacy-prior': 'superseded', undone: null, lessons: 0 }, after: before });
  expect({ answers, lesson: [lesson.status, ((await lesson.json()) as any).code], controls })
    .toEqual({ answers: refused.map(body => [body.action, 409, 'MEMORY_MOVED_TO_CORE']), lesson: [409, 'MEMORY_MOVED_TO_CORE'], controls: [200, 200, 200] });
}, 120000);

it('W-D4-LESSON-UNDO with the new core on, undoing a lesson that replaced an earlier one takes the lesson away and leaves the earlier one retired (no old lesson comes back)', async () => {
  seedLegacy();
  const bot = await make('Door fixture lesson undo');
  const lessons = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try { return Object.fromEntries(db.prepare("SELECT id,state FROM memory_lessons WHERE id LIKE 'door-lesson-%' AND version=(SELECT MAX(version) FROM memory_lessons m WHERE m.id=memory_lessons.id) ORDER BY id").all().map((row: any) => [row.id, row.state])); } finally { db.close(); }
  };
  { // a 1.0.24 style lesson replaced by a later one, with the learning event that records the replacement
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
    try {
      db.exec('PRAGMA busy_timeout=10000');
      const now = Date.now(), lesson = db.prepare("INSERT INTO memory_lessons(id,version,bot_id,scope,kind,text,origin,state,learning_event_id,created_at,spec) VALUES(?,1,?,'bot','style',?,'typed',?,?,?,?)");
      lesson.run('door-lesson-old', bot.id, 'Keep replies brief.', 'retired', null, now - 2000, JSON.stringify({ kind: 'length', value: 'brief' }));
      lesson.run('door-lesson-new', bot.id, 'Give detailed replies.', 'active', 'door-lesson-event', now - 1000, JSON.stringify({ kind: 'length', value: 'detailed' }));
      db.prepare("INSERT INTO memory_learning_events(id,scope_id,kind,bot_id,detail,created_at) VALUES('door-lesson-event','door-legacy-scope','lesson-learned',?,?,?)").run(bot.id, JSON.stringify({ lessonId: 'door-lesson-new', supersedes: ['door-lesson-old'] }), now - 1000);
    } finally { db.close(); }
  }
  const before = lessons();
  const undo = await fetch(`${fixture.info.url}/api/bots/${bot.id}/lessons/door-lesson-new`, { method: 'DELETE', headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': 'door-lesson-undo-1' }, body: JSON.stringify({ expectedRevision: 1 }) });
  // the undo itself ran (the newer lesson is undone): the positive control for "the earlier one stays retired"
  expect({ before, undo: undo.status, after: lessons() }).toEqual({ before: { 'door-lesson-new': 'active', 'door-lesson-old': 'retired' }, undo: 200, after: { 'door-lesson-new': 'undone', 'door-lesson-old': 'retired' } });
}, 120000);

it('W-D4-CAPTURE with the new core on, an owner line captured in a direct chat makes no old-store record: its capture job completes, and no source chunk or thread checkpoint holds its words', async () => {
  const bot = await make('Door fixture capture');
  const line = 'Door capture line: the fixture keeps cobalt lanterns.';
  await run(bot, [], undefined, line);
  const read = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try {
      // the positive control: the owner line's own capture job ran to the end (so an empty old store is not a worker that never ran)
      const job = db.prepare("SELECT j.status FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id WHERE s.thread_id=? AND s.id LIKE 'message:%' AND j.status='complete' AND EXISTS (SELECT 1 FROM memory_source_versions v WHERE v.source_id=s.id AND instr(v.payload,'cobalt lanterns')>0) LIMIT 1").get(bot.threadId)?.status ?? null;
      const rows = db.prepare("SELECT kind,state FROM memory_records WHERE instr(text,'cobalt lanterns')>0 ORDER BY kind").all().map((row: any) => `${row.kind}:${row.state}`);
      return { job, rows };
    } finally { db.close(); }
  };
  await expect.poll(() => read().job, { timeout: 60000 }).toBe('complete');
  // the worker publishes the chunks in the same transaction that completes the job; a thread checkpoint would follow on the next idle pass
  await new Promise(resolve => setTimeout(resolve, 3000));
  expect({ unsettled, ...read() }).toEqual({ unsettled: 0, job: 'complete', rows: [] });
}, 120000);

it('W-D4-NOTEBOOK with the new core on, a bot\'s notebook that a 1.0.24 install tracked is not imported into the old store when it changes, nor walked in when found', async () => {
  expect((await api('POST', '/api/memory/action', { action: 'configure', mode: 'active' })).status).toBe(200);
  seedLegacy();
  const bot = await make('Door fixture notebook');
  const folder = join(fixture.info.dataDir, 'workspaces', bot.id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'MEMORY.md'), 'Door notebook: the fixture keeps umber kettles, a durable line longer than the seed.');
  { // the notebook link a 1.0.24 install left (memory_scope_bindings, as import.ts writes it): tracked, its file since edited by the owner
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
    try {
      db.exec('PRAGMA busy_timeout=10000');
      db.prepare("INSERT INTO memory_scope_bindings VALUES(?,'door-legacy-scope','system','notebook-link',0,'granted',?)").run(`notebook-link:door-${bot.id}`, JSON.stringify({ selection: { kind: 'bot', botId: bot.id }, hash: 'door-before-the-edit', status: 'current', checkedAt: 1 }));
    } finally { db.close(); }
  }
  const rows = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try { return db.prepare("SELECT kind,state FROM memory_records WHERE instr(text,'umber kettles')>0 ORDER BY kind").all().map((row: any) => `${row.kind}:${row.state}`); } finally { db.close(); }
  };
  // An import without its mode guard must have the evidence index available to write.
  await expect.poll(() => {
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try { return Number(db.prepare("SELECT ready FROM memory_late_build WHERE name='evidence'").get()?.ready); }
    finally { db.close(); }
  }, { timeout: 60000 }).toBe(1);
  // Drive the worker's real passes on this notebook so absence is checked after the work ran.
  expect((await api('POST', `/fixture/notebook-pass?bot=${bot.id}&pass=tracked`)).status).toBe(200);
  expect(rows()).toEqual([]);
  expect((await api('POST', `/fixture/notebook-pass?bot=${bot.id}&pass=detected`)).status).toBe(200);
  expect({ notebook: existsSync(join(folder, 'MEMORY.md')), rows: rows() }).toEqual({ notebook: true, rows: [] });
}, 120000);

it("W-RENDER-PIN a note the owner's turn saved is in the prompt of the bot's next turn, and in no other bot's prompt", async () => {
  const bot = await make('Door fixture render', 'no-limits', 'memcoreseen'), other = await make('Door fixture render other', 'no-limits', 'memcoreseen');
  const first = await turnOf(bot, [save('The fixture keeps saffron sextants.', 'door-render')]);
  const next = await turnOf(bot), others = await turnOf(other);
  const day = new Date().toISOString().slice(0, 4);
  expect({ unsettled, place: first.calls[0]?.result?.place, first: first.prompt.includes('saffron sextants'), next: next.prompt.includes('The fixture keeps saffron sextants.'), heading: next.prompt.includes(`${HEADING}\n[${day}`),
    reached: [next.prompt.includes('Door turn'), others.prompt.includes('Door turn')], other: others.prompt.includes('saffron sextants'), otherHeading: others.prompt.includes(HEADING) })
    .toEqual({ unsettled: 0, place: `direct:${bot.id}`, first: false, next: true, heading: true, reached: [true, true], other: false, otherHeading: false });
}, 240000);

it('W-RENDER-GONE a corrected note shows only its new words in the next prompt, and a forgotten note is in no later prompt', async () => {
  const bot = await make('Door fixture render gone', 'no-limits', 'memcoreseen');
  const saved = await turnOf(bot, [save('The fixture keeps khaki anvils.', 'door-gone-1'), save('The fixture keeps lilac bellows.', 'door-gone-2')]);
  const before = await turnOf(bot, [save('The fixture keeps ebony anvils.', 'door-gone-3', saved.calls[0]?.result?.noteId ?? 'none')]);
  const fixed = await turnOf(bot, [{ route: FORGET, body: { noteIds: [saved.calls[1]?.result?.noteId ?? 'none'] } }]);
  const after = await turnOf(bot);
  const shows = (prompt: string) => ['khaki anvils', 'ebony anvils', 'lilac bellows'].map(words => prompt.includes(`The fixture keeps ${words}.`));
  expect({ unsettled, fix: before.calls[0]?.status, forgot: [fixed.calls[0]?.status, fixed.calls[0]?.result?.notes], before: shows(before.prompt), fixed: shows(fixed.prompt), after: shows(after.prompt) })
    .toEqual({ unsettled: 0, fix: 200, forgot: [200, 1], before: [true, false, true], fixed: [false, true, true], after: [false, true, false] });
}, 240000);

it('W-RENDER-OUTSIDE a note saved on a turn that read outside content is not put in the prompt (search still finds it, marked); a clean note of another bot is in its own', async () => {
  // `memcoredoor` turns start marked as having read outside content, so its note is kept as outside-derived; `memcoreseen` turns start clean
  const marked = await make('Door fixture render outside'), clean = await make('Door fixture render clean', 'no-limits', 'memcoreseen');
  await turnOf(marked, [save('The fixture keeps topaz sundials.', 'door-render-outside')]);
  await turnOf(clean, [save('The fixture keeps garnet sundials.', 'door-render-outside')]);
  const markedNext = await turnOf(marked, [find('topaz sundials')]), cleanNext = await turnOf(clean);
  expect({ unsettled, clean: cleanNext.prompt.includes('The fixture keeps garnet sundials.'), reached: markedNext.prompt.includes('Door turn'), marked: markedNext.prompt.includes('topaz sundials'), markedHeading: markedNext.prompt.includes(HEADING),
    found: texts(markedNext.calls[0]), outside: (markedNext.calls[0]?.result?.hits ?? []).map((hit: any) => hit.outsideDerived) })
    .toEqual({ unsettled: 0, clean: true, reached: true, marked: false, markedHeading: false, found: ['The fixture keeps topaz sundials.'], outside: [true] });
}, 240000);

/** One line sent to the bot's chat by a request that proves no owner surface (no desktop secret): the turn it starts is not the owner's own typed line. */
async function unprovenTurn(bot: Bot): Promise<{ status: number; prompt: string }> {
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), '[]');
  const before = results().length;
  const response = await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ threadId: bot.threadId, text: `Door turn ${++turn}.` }) });
  if (response.status === 202) await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
  return { status: response.status, prompt: results()[before]?.prompt ?? '' };
}

it("W-RENDER-TYPED a turn that is not the owner's own typed line carries no saved notes; the owner's typed turns before and after it do", async () => {
  const bot = await make('Door fixture render typed', 'no-limits', 'memcoreseen');
  await turnOf(bot, [save('The fixture keeps walnut abacuses.', 'door-render-typed')]);
  const typed = await turnOf(bot), unproven = await unprovenTurn(bot), again = await turnOf(bot);
  const shows = (prompt: string) => [prompt.includes('Door turn'), prompt.includes('walnut abacuses'), prompt.includes(HEADING)];
  expect({ unsettled, typed: shows(typed.prompt), sent: unproven.status, unproven: shows(unproven.prompt), again: shows(again.prompt) })
    .toEqual({ unsettled: 0, typed: [true, true, true], sent: 202, unproven: [true, false, false], again: [true, true, true] });
}, 240000);
}


// Rows added by r10 (ASTRA pre-check pass 2 H-B, OPUS and FABLE on 32496ecb8e): a kept engine session was handed the note text, so a forget or a
// correction must end that session. `resumed` is what the engine itself was told for the turn: a resume cursor and no session reset.
/** One owner line on an engine that keeps its session; answers whether the engine was told to resume, and the prompt. */
async function keptTurn(bot: Bot, plan: Array<{ route: string; body: unknown }> = []): Promise<{ resumed: boolean; has: (words: string) => boolean; calls: Call[] }> {
  const before = results().length, calls = await run(bot, plan), prompt = results()[before]?.prompt ?? '';
  return { resumed: results()[before]?.resumed === true, has: words => prompt.includes(words), calls };
}

if (group === 'Turns') {
it('W-FORGET-SESSION a forgotten note ends the kept engine session that was handed it; a bot that forgot nothing keeps resuming', async () => {
  const bot = await make('Door fixture kept forget', 'no-limits', 'memcorekept'), still = await make('Door fixture kept still', 'no-limits', 'memcorekept');
  const saved = await keptTurn(bot, [save('The fixture keeps maroon gimbals.', 'door-kept-forget')]);
  await keptTurn(still, [save('The fixture keeps maroon pulleys.', 'door-kept-still')]);
  const held = await keptTurn(bot), stillHeld = await keptTurn(still);
  const forgot = await keptTurn(bot, [{ route: FORGET, body: { noteIds: [saved.calls[0]?.result?.noteId ?? 'none'] } }]);
  const after = await keptTurn(bot), later = await keptTurn(bot), stillAfter = await keptTurn(still);
  expect({ unsettled, forgot: [forgot.calls[0]?.status, forgot.calls[0]?.result?.notes], held: [held.resumed, held.has('maroon gimbals')], stillHeld: [stillHeld.resumed, stillHeld.has('maroon pulleys')],
    after: [after.resumed, after.has('maroon gimbals'), after.has('Door turn')], later: later.resumed, stillAfter: [stillAfter.resumed, stillAfter.has('maroon pulleys')] })
    .toEqual({ unsettled: 0, forgot: [200, 1], held: [true, true], stillHeld: [true, true], after: [false, false, true], later: true, stillAfter: [true, true] });
}, 300000);

it('W-CORRECT-SESSION a corrected note ends the kept engine session that was handed the old words', async () => {
  const bot = await make('Door fixture kept correct', 'no-limits', 'memcorekept');
  const saved = await keptTurn(bot, [save('The fixture keeps ochre gimbals.', 'door-kept-correct-1')]);
  const held = await keptTurn(bot);
  const fixed = await keptTurn(bot, [save('The fixture keeps umber gimbals.', 'door-kept-correct-2', saved.calls[0]?.result?.noteId ?? 'none')]);
  const after = await keptTurn(bot), later = await keptTurn(bot);
  expect({ unsettled, fix: fixed.calls[0]?.status, held: [held.resumed, held.has('ochre gimbals')], after: [after.resumed, after.has('ochre gimbals'), after.has('umber gimbals')], later: [later.resumed, later.has('umber gimbals')] })
    .toEqual({ unsettled: 0, fix: 200, held: [true, true], after: [false, false, true], later: [true, true] });
}, 300000);


// Rows added by r11 (ASTRA :10733 H-C, OPUS :10735 HIGH 1): the forget commits in ANOTHER chat of the bot while this chat's turn is already past the
// dispatch's stale check and waits inside the engine's sendTurn, before its write (the fixture's session gate holds a line that says "Held door turn").
/** The held turn, the forget in the bot's second chat, the gate opened, and the bot's next two lines. `raced` is what the engine was told for the held line (none: never sent); `owner` is the held line kept in the chat and which refusal line is shown there. */
async function race(instanceId: string, words: string, fixed?: string) {
  const bot = await make(`Door fixture ${instanceId} ${words}`, 'no-limits', instanceId), gate = join(fixture.info.dataDir, `${instanceId}-gate`), plan = join(fixture.info.dataDir, 'memcore-door-plan.json');
  const second = await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Door fixture second chat' });
  const saved = await keptTurn(bot, [save(`The fixture keeps ${words}.`, `door-race-${instanceId}-${words.split(' ')[0]}`)]);
  const held = await keptTurn(bot), before = results().length;
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  writeFileSync(plan, '[]'); for (const file of [gate, `${gate}.waiting`]) rmSync(file, { force: true }); // an earlier row of this engine opened its gate
  const sent = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Held door turn.' });
  await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 60000 }).toBe(true);
  // the held turn has written nothing yet; the owner's other chat with the bot forgets the note now (or, with `fixed`, corrects it)
  writeFileSync(plan, JSON.stringify([fixed ? save(`The fixture keeps ${fixed}.`, `door-race-fix-${instanceId}`, saved.calls[0]?.result?.noteId ?? 'none') : { route: FORGET, body: { noteIds: [saved.calls[0]?.result?.noteId ?? 'none'] } }]));
  const other = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: second.body.task?.threadId, text: `Door turn ${++turn}.` });
  await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  const forgot = results()[before]?.calls[0];
  writeFileSync(plan, '[]'); writeFileSync(gate, 'open');
  await expect.poll(busy, { timeout: 60000 }).toBe(false); // busy since the line was held: the turn has ended, sent or refused
  const later = await keptTurn(bot), last = await keptTurn(bot), shown = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body);
  const raced = results().slice(before + 1, -2); // every engine turn of this row after the forget, but the two later lines: a late write of the held turn is counted
  const told = (entry: { prompt?: string; resumed?: boolean }) => [entry.resumed === true, (entry.prompt ?? '').includes(words), (entry.prompt ?? '').includes('Held door turn')];
  return { unsettled, posts: [sent.status, other.status], forgot: [forgot?.status, forgot?.result?.notes ?? forgot?.result?.saved], held: [held.resumed, held.has(words)], raced: raced.map(told), fixed: fixed ? [raced.every(entry => (entry.prompt ?? '').includes(fixed)), later.has(fixed)] : [], engineTurns: results().length - before,
    owner: [shown.includes('Held door turn.'), shown.includes('previous attempt may have started') ? 'changed' : shown.includes('did not send it twice') ? 'resend' : 'none'], later: [later.resumed, later.has(words)], last: [last.resumed, last.has(words)] };
}

it('W-FORGET-RACE a note forgotten in another chat while a turn waits to be written: the turn is sent once, on a new session, without the note', async () => {
  expect(await race('memcoregate', 'sepia gimbals'))
    .toEqual({ unsettled: 0, posts: [202, 202], forgot: [200, 1], held: [true, true], raced: [[false, false, true]], fixed: [], engineTurns: 4, owner: [true, 'none'], later: [true, false], last: [true, false] });
}, 300000);

it('W-FORGET-RACE-PLAIN the same on an engine whose writes cannot be proven unsent: the held turn is not sent at all, and the next line starts a new session', async () => {
  expect(await race('memcoregateplain', 'russet gimbals'))
    .toEqual({ unsettled: 0, posts: [202, 202], forgot: [200, 1], held: [true, true], raced: [], fixed: [], engineTurns: 3, owner: [true, 'changed'], later: [false, false], last: [true, false] });
}, 300000);

it('W-CORRECT-RACE a note corrected in another chat while a turn waits to be written: the turn is sent once, on a new session, with only the new words', async () => {
  expect(await race('memcoregate', 'olive gimbals', 'hazel gimbals'))
    .toEqual({ unsettled: 0, posts: [202, 202], forgot: [200, true], held: [true, true], raced: [[false, false, true]], fixed: [true, true], engineTurns: 4, owner: [true, 'none'], later: [true, false], last: [true, false] });
}, 300000);

// The Antigravity order (antigravity.ts:803 then :1359): the engine fences its launch first, sets up with that attempt still open, and its prompt goes out at a second fence.
it('W-FORGET-RACE-TWO the forget lands between an engine launch fence and its prompt fence: the prompt is not written, and the next line starts a new session', async () => {
  expect(await race('memcoregatetwo', 'amber gimbals'))
    .toEqual({ unsettled: 0, posts: [202, 202], forgot: [200, 1], held: [true, true], raced: [], fixed: [], engineTurns: 3, owner: [true, 'resend'], later: [false, false], last: [true, false] });
}, 300000);

// The Antigravity NO-RELAY order (ASTRA :10747 H-D; antigravity.ts:803 launch fence, awaited setup, :1373 fencedSubmit with no second fence).
it('W-FORGET-RACE-NORELAY the forget lands after the engine one launch fence and before its fenced prompt write: the prompt is not written, and the next line starts a new session', async () => {
  expect(await race('memcoregatenorelay', 'umber gimbals'))
    .toEqual({ unsettled: 0, posts: [202, 202], forgot: [200, 1], held: [true, true], raced: [], fixed: [], engineTurns: 3, owner: [true, 'resend'], later: [false, false], last: [true, false] });
}, 300000);

// The same order, ended the way the real driver ends it (antigravity.ts:1362-1372): the refused write is caught, the engine hands its turn id back, settles the turn refused and confirms its process closed (FAKE_LATE_TEARDOWN; without that confirmation the chat is held with the existing restart line).
it('W-FORGET-RACE-NORELAY-SETTLE the same, on an engine that catches the refused write and hands its turn back: the prompt is not written, the chat is not left busy, and the next line starts a new session', async () => {
  expect(await race('memcoregatesettle', 'teal gimbals'))
    .toEqual({ unsettled: 0, posts: [202, 202], forgot: [200, 1], held: [true, true], raced: [], fixed: [], engineTurns: 3, owner: [true, 'resend'], later: [false, false], last: [true, false] });
}, 300000);
}

// Rows added by r13 (ASTRA :10771, OPUS :10770 HIGH 1; SITES.md INVARIANT P, site P9b): the REAL openai-chat driver on a Flux address. Its request
// waits for the spend gate's answer (server/flux-start-gate.ts) before it is sent; a forget or a correction that commits in the bot's other chat
// during that wait must not let the waiting request carry the withdrawn words. Only the outside is stood in for: the Flux address answers from
// inside the server process (no network), and the spend gate's real answer is followed by a wait the row opens. The driver, its fence and the
// dispatch are the shipped ones. Owners: these rows = q1025-memcore; the driver's send order (openai-chat.ts) = OPEN NO-OWNER, changed here.
const FLUX_FIXTURE = `
    const fluxFs = await import('node:fs'), fluxPath = await import('node:path'), fluxModule = await import('node:module');
    const fluxFile = name => fluxPath.join(process.env.MURAGE_DATA_DIR, name), fluxLine = String.fromCharCode(10), fluxFromDriver = () => /\\/drivers\\/openai-(chat|compat)\\.ts/.test(String(new Error().stack));
    fluxModule.registerHooks({load(url, context, next) {
      if (!url.split('?')[0].endsWith('/server/flux-start-gate.ts')) return next(url, context);
      const source = fluxFs.readFileSync(new URL(url.split('?')[0]), 'utf8'), door = 'if (installed) await installed.authorizeFluxDispatch(key);';
      if (source.split(door).length !== 2) throw Error('spend gate door anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replace(door, door + ' await globalThis.doorSpendHold?.();')};
    }});
    // one armed wait: the next spend-gate answer asked for by the chat driver is held until the row opens it
    globalThis.doorSpendHold = async () => {
      if (!fluxFromDriver() || !fluxFs.existsSync(fluxFile('memcoreflux-hold'))) return;
      fluxFs.rmSync(fluxFile('memcoreflux-hold')); fluxFs.writeFileSync(fluxFile('memcoreflux-hold.waiting'), '1');
      while (!fluxFs.existsSync(fluxFile('memcoreflux-open'))) await new Promise(resolve => setTimeout(resolve, 25));
    };
    const fluxNetwork = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = String(typeof input === 'object' && input && 'url' in input ? input.url : input), driver = fluxFromDriver();
      // only the chat driver's own requests are answered here; every other caller (the mail rows' store, background calls) keeps what it had
      if (!driver || !url.startsWith('https://api.fluxrouter.ai/')) return fluxNetwork(input, init);
      const json = (status, body) => new Response(JSON.stringify(body), {status, headers: {'content-type':'application/json'}});
      if (!url.split('?')[0].endsWith('/chat/completions')) return url.split('?')[0].endsWith('/models') ? json(200, {data:[{id:'door-flux-1'}]}) : json(404, {error:{message:'not in the fixture'}});
      const sent = String(init?.body ?? ''), calls = [], usage = {prompt_tokens:1,completion_tokens:1,total_tokens:2};
      if (driver) {
        // the model's side of the turn: it makes the memory calls the plan lists, with the turn's own credential, as the other rows' engine does
        const env = globalThis.doorFluxEnv, whole = JSON.parse(fluxFs.readFileSync(fluxFile('memcore-door-plan.json'), 'utf8')), plan = whole.filter(step => step.route), ask = whole.find(step => step.tool); /* r16: a step {tool, arguments} is the MODEL asking for that tool of the memory mount, under the name the driver listed it by (or, when it is not listed, the name it would have had next to memory_search) */ if (ask) { fluxFs.writeFileSync(fluxFile('memcore-door-plan.json'), JSON.stringify(whole.filter(step => step.tool).slice(1))); /* r17: the model may ask for one tool per request, in order; a step with wait is a model that answers only once the row opens it, and a step with arm holds the turn's NEXT request at the spend gate */ if (ask.wait) { fluxFs.writeFileSync(fluxFile('memcoreflux-model.waiting'), '1'); while (!fluxFs.existsSync(fluxFile('memcoreflux-model-open'))) { if (init?.signal?.aborted) throw new DOMException('This operation was aborted', 'AbortError'); await new Promise(resolve => setTimeout(resolve, 25)); } /* r49: a held model answer ends with the request when the driver aborts it, as a real fetch does */ fluxFs.rmSync(fluxFile('memcoreflux-model-open')); } if (ask.arm) fluxFs.writeFileSync(fluxFile('memcoreflux-hold'), '1'); let listed = []; try { listed = (JSON.parse(sent).tools ?? []).map(tool => String(tool?.function?.name ?? '')); } catch {} const search = listed.find(name => name.endsWith('memory_search')) ?? 'memory_search', name = listed.find(name => name.endsWith(ask.tool)) ?? search.replace('memory_search', ask.tool), call = {id:'call_door_' + whole.filter(step => step.tool).length,type:'function',function:{name,arguments:JSON.stringify(ask.arguments)}}; fluxFs.appendFileSync(fluxFile('memcore-flux-requests.jsonl'), JSON.stringify({calls, sent, asked: name}) + fluxLine);
          const batch = ask.batch ? ask.batch.map((args, index) => ({...call, id:call.id + '_' + index, function:{name,arguments:JSON.stringify(args)}})) : [call];
          let asStream = false; try { asStream = JSON.parse(sent).stream === true; } catch {} if (!asStream) return json(200, {id:'door-flux',object:'chat.completion',choices:[{index:0,message:{role:'assistant',content:null,tool_calls:batch},finish_reason:'tool_calls'}],usage}); const part = body => 'data: ' + JSON.stringify(body) + fluxLine + fluxLine; return new Response(part({id:'door-flux',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:null,tool_calls:batch.map((item,index) => ({index,...item}))},finish_reason:null}]}) + part({id:'door-flux',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'tool_calls'}],usage}) + 'data: [DONE]' + fluxLine + fluxLine, {status:200, headers:{'content-type':'text/event-stream'}}); }
        if (plan.length) {
          fluxFs.writeFileSync(fluxFile('memcore-door-plan.json'), '[]');
          const {turnSecret} = await import(${JSON.stringify(new URL('./turn-credential.ts', import.meta.url).href)});
          for (const step of plan) { const response = await fluxNetwork(new URL(step.route, env.MURAGE_HARNESS_URL), {method:'POST', headers:{'content-type':'application/json', authorization:'Bearer ' + turnSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(step.body)}); calls.push({status: response.status, result: await response.json().catch(() => null)}); }
        }
        fluxFs.appendFileSync(fluxFile('memcore-flux-requests.jsonl'), JSON.stringify({calls, sent}) + fluxLine);
      }
      let stream = false; try { stream = JSON.parse(sent).stream === true; } catch {}
      if (!stream) return json(200, {id:'door-flux',object:'chat.completion',choices:[{index:0,message:{role:'assistant',content:'Flux door reply.'},finish_reason:'stop'}],usage});
      const chunk = body => 'data: ' + JSON.stringify(body) + fluxLine + fluxLine;
      return new Response(chunk({id:'door-flux',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',content:'Flux door reply.'},finish_reason:null}]}) + chunk({id:'door-flux',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'stop'}],usage}) + 'data: [DONE]' + fluxLine + fluxLine, {status:200, headers:{'content-type':'text/event-stream'}});
    };
    { const {BUILT_IN_DRIVERS: fluxDrivers} = await import(${JSON.stringify(new URL('./drivers/builtIn.ts', import.meta.url).href)});
      for (const kind of ['openai-compat', 'grok', 'minimax']) { const real = fluxDrivers.find(driver => driver.driverKind === kind); if (!real) throw Error(kind + ' driver missing');
      const create = real.create;
      // the shipped driver, unchanged; the row only reads the memory credential each turn was handed
      real.create = async function (input) { const made = await create.call(this, input), adapter = made.adapter, send = adapter.sendTurn; adapter.sendTurn = turn => { globalThis.doorFluxEnv = turn.integrations?.memory?.env; return send.call(adapter, turn); }; return made; }; }
    }
`;
const fluxPath = () => join(fixture.info.dataDir, 'memcore-flux-requests.jsonl');
const fluxSent = (): Array<{ calls: Call[]; sent: string }> => existsSync(fluxPath()) ? readFileSync(fluxPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
/** One owner line of a Flux bot, to its end: every request the driver sent for it. */
async function fluxTurn(bot: Bot, threadId: string, text: string, plan: unknown[] = [], settles = true) {
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify(plan));
  const before = fluxSent().length, busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId, text })).status).toBe(202);
  await expect.poll(() => fluxSent().length, { timeout: 60000 }).toBeGreaterThan(before);
  if (settles) await expect.poll(busy, { timeout: 60000 }).toBe(false); // the bot stays busy while its other chat's line is held
  return fluxSent().slice(before);
}
/** A note saved and handed to the chat; a line whose request waits for the spend gate; the forget (or, with `fixed`, the correction) in the bot's second chat; the gate opened. */
async function fluxRace(words: string, fixed?: string) {
  const bot = await make(`Door fixture flux ${turn}`, 'no-limits', 'memcoreflux'), file = (name: string) => join(fixture.info.dataDir, name);
  const second = await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Door fixture flux second chat' });
  const saved = (await fluxTurn(bot, bot.threadId, `Door turn ${++turn}.`, [save(`The fixture keeps ${words}.`, `door-flux-${words.split(' ')[0]}`)]))[0]?.calls[0];
  const given = await fluxTurn(bot, bot.threadId, `Door turn ${++turn}.`), before = fluxSent().length;
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  for (const name of ['memcoreflux-open', 'memcoreflux-hold.waiting']) rmSync(file(name), { force: true });
  writeFileSync(file('memcore-door-plan.json'), '[]'); writeFileSync(file('memcoreflux-hold'), '1');
  const sent = await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Held flux turn.' });
  await expect.poll(() => existsSync(file('memcoreflux-hold.waiting')), { timeout: 60000 }).toBe(true);
  const waiting = fluxSent().length - before; // the held line has sent nothing: its request waits for the spend gate
  const other = await fluxTurn(bot, second.body.task?.threadId, `Door turn ${++turn}.`, [fixed ? save(`The fixture keeps ${fixed}.`, `door-flux-fix-${fixed.split(' ')[0]}`, saved?.result?.noteId ?? 'none') : { route: FORGET, body: { noteIds: [saved?.result?.noteId ?? 'none'] } }], false);
  const mark = fluxSent().length;
  writeFileSync(file('memcoreflux-open'), '1');
  await expect.poll(busy, { timeout: 60000 }).toBe(false);
  await new Promise(resolve => setTimeout(resolve, 500)); // a late request of the held line would land here and is counted below
  const raced = fluxSent().slice(mark), later = await fluxTurn(bot, bot.threadId, `Door turn ${++turn}.`), shown = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body);
  return { posts: [sent.status, saved?.status, other[0]?.calls[0]?.status], given: given.some(entry => entry.sent.includes(words)), waiting,
    // what left for the Flux address after the forget committed: no request may carry the withdrawn words
    leaked: [...raced, ...later].filter(entry => entry.sent.includes(words)).length,
    held: [raced.length, raced.filter(entry => entry.sent.includes('Held flux turn')).length], fixed: fixed ? [...raced, ...later].every(entry => entry.sent.includes(fixed)) : null,
    // the held line stays in the chat with the existing line that asks for it again; `replies` counts every answer shown there (two before the held line, one after)
    owner: [shown.includes('Held flux turn.'), shown.includes("couldn't start this reply. Send it again.")], replies: shown.split('Flux door reply.').length - 1, later: later.length };
}

if (group === 'Tools') {
// W-H76-ROOM (MAIN :33394 item 2): the room form of W-H76-ROUND, the FIRST Tools row (no bot of this server deleted yet, so no revoke walk
// sends the room line to the last resort, which has no memory mount and so no tool round: the walks and offers columns). The owner's line in
// an owner-only room on the shipped openai-compat driver; the model's first answer asks for memory_search, the turn's next request (the tool
// round, which sends the whole conversation again) is held at the spend gate ahead of its write fence; the owner forgets the bot's note in
// Settings; the round is let go. Nothing may leave for the engine after that forget: on b84edc611a the room passes no beforeRound and its
// own checks stop asking after the first confirmed write, so the round is sent; mutant M-DROPROOMFENCE: the room beforeRound removed.
// It also guards the ROOM delivery acknowledgement (MAIN :33394 item 1; H76-ACK's room half reads the room's rows, so it stays green without it):
// mutant M-DROPROOMACK, the room's onEngineWrite removed, leaves the turn with no confirmed write, the fence never asks, and the round is sent.
it('W-H76-ROOM a note forgotten after a room turn\'s first provider response: no later request of that room turn is sent', async () => {
  const bot = await make('Door fixture round room', 'no-limits', 'memcoreflux'), file = (name: string) => join(fixture.info.dataDir, name);
  const room = (await api('POST', '/api/groups', { name: 'Door round room', memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } })).body.group as { id: string };
  const saved = await fluxSave(bot, 'hazel lanterns', 'door-round-room'), noteIds = [saved?.result?.noteId ?? 'none'];
  for (const name of ['memcoreflux-open', 'memcoreflux-hold', 'memcoreflux-hold.waiting']) rmSync(file(name), { force: true });
  const walks = activeWalks(), before = fluxSent().length;
  writeFileSync(file('memcore-door-plan.json'), JSON.stringify([{ tool: 'memory_search', arguments: { query: 'zz-none' }, arm: true }]));
  const posted = (await api('POST', `/api/groups/${room.id}/messages`, { text: `Door room turn ${++turn}.` })).status;
  await expect.poll(() => existsSync(file('memcoreflux-hold.waiting')), { timeout: 60000 }).toBe(true);
  const first = fluxSent().slice(before) as FluxRequest[];
  const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds })).status;
  const mark = fluxSent().length;
  writeFileSync(file('memcoreflux-open'), '1');
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  await expect.poll(busy, { timeout: 60000 }).toBe(false);
  rmSync(file('memcoreflux-open'), { force: true });
  await new Promise(resolve => setTimeout(resolve, 500)); // a late request of the turn would land here and is counted below
  const after = fluxSent().slice(mark) as FluxRequest[];
  expect({ unsettled, walks, saved: saved?.status, posted, first: [first.length, offers(first), first[0]?.sent.includes(`Door room turn ${turn}.`)], forgot, after: after.length, found: await fluxFind(bot, 'hazel lanterns') })
    .toEqual({ unsettled: 0, walks: 0, saved: 200, posted: 202, first: [1, [true, false], true], forgot: 200, after: 0, found: [] });
}, 300000);

it('W-FORGET-RACE-FLUX a note forgotten in another chat while a Flux request waits for the spend gate: no request carries the forgotten words', async () => {
  expect(await fluxRace('ivory gimbals'))
    .toEqual({ posts: [202, 200, 200], given: true, waiting: 0, leaked: 0, held: [0, 0], fixed: null, owner: [true, true], replies: 3, later: 1 });
}, 300000);

it('W-CORRECT-RACE-FLUX a note corrected in another chat while a Flux request waits for the spend gate: no request carries the old words', async () => {
  expect(await fluxRace('coral gimbals', 'pearl gimbals'))
    .toEqual({ posts: [202, 200, 200], given: true, waiting: 0, leaked: 0, held: [0, 0], fixed: true, owner: [true, true], replies: 3, later: 1 });
}, 300000);

// Rows added by r14: the mode table at the turn render door (DESIGN-MEMRAW-1025 section 6: in Paused, Off and Capture only there is no recall
// and no pinned note; "what is saved stays saved"). The mode is set by the owner's Settings action (POST /api/memory/action configure); each
// line is the shipped openai-compat driver's own request, in a NEW chat of the bot so no earlier prompt of that chat is replayed in it. In the mode the turn's search, save and forget are each refused, so the note is neither read, added to nor removed.
/** A note saved while memory is on; one owner line with memory on, one in `mode`, one after memory is on again. What each request carried. */
async function modeRender(mode: 'paused' | 'capture' | 'off', words: string) {
  const bot = await make(`Door fixture mode ${mode}`, 'no-limits', 'memcoreflux');
  const line = async (title: string, plan: unknown[] = []) => fluxTurn(bot, (await api('POST', `/api/bots/${bot.id}/tasks`, { title: `Door fixture mode chat ${title}` })).body.task?.threadId, `Door turn ${++turn}.`, plan);
  const carried = (sent: Array<{ sent: string }>) => [sent.some(entry => entry.sent.includes('Door turn')), sent.some(entry => entry.sent.includes(`The fixture keeps ${words}.`)), sent.some(entry => entry.sent.includes(HEADING.slice(0, 11)))];
  const set = async (to: string) => (await api('POST', '/api/memory/action', { action: 'configure', mode: to })).status;
  const saved = (await fluxTurn(bot, bot.threadId, `Door turn ${++turn}.`, [save(`The fixture keeps ${words}.`, `door-mode-${mode}`)]))[0]?.calls[0];
  const on = await line('on');
  let during: Array<{ sent: string; calls?: Call[] }> = [], status: number[] = [];
  try { status = [await set(mode)]; during = await line('during', [find(words), save(`The fixture keeps ${words} twice.`, `door-mode-in-${mode}`), { route: FORGET, body: { noteIds: [saved?.result?.noteId ?? 'none'] } }]); } finally { status.push(await set('active')); }
  const after = await line('after', [find(words)]);
  return { saved: saved?.status, set: status, on: carried(on), during: carried(during), tools: (during[0]?.calls ?? []).map(call => `${call.status} ${call.result?.error}`), after: carried(after), found: texts(after[0]?.calls[0]) };
}
const modeRow = (words: string) => ({ saved: 200, set: [200, 200], on: [true, true, true], during: [true, false, false], tools: Array(3).fill('409 MEMORY_NOT_ACTIVE'), after: [true, true, true], found: [`The fixture keeps ${words}.`] });

it('W-MODE-PAUSED with memory paused the owner line carries no saved note; with memory on again the note is back and found', async () => {
  expect(await modeRender('paused', 'amber trivets')).toEqual(modeRow('amber trivets'));
}, 300000);

it('W-MODE-CAPTURE with memory set to capture only the owner line carries no saved note; with memory on again the note is back and found', async () => {
  expect(await modeRender('capture', 'cobalt trivets')).toEqual(modeRow('cobalt trivets'));
}, 300000);

it('W-MODE-OFF with memory off the owner line carries no saved note; with memory on again the note is back and found', async () => {
  expect(await modeRender('off', 'russet trivets')).toEqual(modeRow('russet trivets'));
}, 300000);

// Row added by r14: the owner's Settings door of the new core (POST /api/memory/action notes-list / notes-forget -> memory/settings.ts
// memoryOwnerRoute -> memcore/door.ts memcoreOwnerDoor). The owner lists the saved notes of every bot and forgets one by its id; the forget is
// the tool's own (the row, its index rows, the bytes) and ends the kept engine session that was handed the note at its next line; until then the answer says the forget is stored, not done.
it("W-SETTINGS-FORGET the owner lists saved notes in Settings and forgets one there: it is in no later prompt, search or byte of the file, and the kept session that held it ends", async () => {
  const bot = await make('Door fixture settings', 'no-limits', 'memcorekept'), other = await make('Door fixture settings other', 'no-limits', 'memcorekept');
  const saved = await keptTurn(bot, [save('The fixture keeps fuchsia capstans.', 'door-settings-1'), save('The fixture keeps sienna windlasses.', 'door-settings-2')]);
  await keptTurn(other, [save('The fixture keeps indigo halyards.', 'door-settings-3')]);
  const held = await keptTurn(bot), gone = saved.calls[0]?.result?.noteId ?? 'none';
  const act = (body: unknown) => api('POST', '/api/memory/action', body);
  /** The row's own notes as the list shows them (the server holds every earlier row's notes too): whose, in its direct place, the words, the state. */
  const listed = async (botId?: string) => { const answer = await act({ action: 'notes-list', limit: 200, ...(botId ? { botId } : {}) });
    return [answer.status, ...(answer.body.notes ?? []).filter((note: any) => /capstans|windlasses|halyards/.test(note.text)).map((note: any) => `${note.botId === bot.id ? 'bot' : note.botId === other.id ? 'other' : 'unknown'} ${note.place === `direct:${note.botId}`} ${note.state} ${note.text}`).sort()]; };
  const before = [await listed(), await listed(other.id)];
  // a request that proves no owner surface, and an id that names no note: neither removes anything
  const unproven = await fetch(fixture.info.url + '/api/memory/action', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'notes-forget', noteIds: [gone] }) });
  const missed = await act({ action: 'notes-forget', noteIds: ['n_000000000000'] }), kept = await listed(bot.id);
  const forgot = await act({ action: 'notes-forget', noteIds: [gone] }), again = await act({ action: 'notes-forget', noteIds: [gone] }); // sent again before the bot's next line: still not done
  const after = await keptTurn(bot, [find('fuchsia capstans'), find('sienna windlasses')]), later = await keptTurn(bot), otherAfter = await keptTurn(other);
  const file = coreBytes();
  expect({ unsettled, held: [held.resumed, held.has('fuchsia capstans')], before, unproven: unproven.status, missed: [missed.status, missed.body.notes, missed.body.done], kept, forgot: [forgot.status, forgot.body.notes, forgot.body.stored, forgot.body.done, forgot.body.pending], again: [again.status, again.body.notes, again.body.stored, again.body.done, again.body.pending],
    after: [after.resumed, after.has('Door turn'), after.has('fuchsia capstans'), after.has('sienna windlasses')], found: [texts(after.calls[0]), texts(after.calls[1])], later: later.resumed,
    other: [otherAfter.resumed, otherAfter.has('indigo halyards')], list: await listed(), inFile: [file.includes('fuchsia capstans'), file.includes('sienna windlasses')] })
    .toEqual({ unsettled: 0, held: [true, true],
      before: [[200, 'bot true active The fixture keeps fuchsia capstans.', 'bot true active The fixture keeps sienna windlasses.', 'other true active The fixture keeps indigo halyards.'], [200, 'other true active The fixture keeps indigo halyards.']],
      unproven: 404, missed: [200, 0, false], kept: [200, 'bot true active The fixture keeps fuchsia capstans.', 'bot true active The fixture keeps sienna windlasses.'], forgot: [200, 1, true, false, ['engine-sessions', 'legacy-copy']], again: [200, 0, true, false, ['engine-sessions', 'legacy-copy']],
      after: [false, true, false, true], found: [[], ['The fixture keeps sienna windlasses.']], later: true, other: [true, true],
      list: [200, 'bot true active The fixture keeps sienna windlasses.', 'other true active The fixture keeps indigo halyards.'], inFile: [false, true] });
}, 300000);

it('W-SETTINGS-PAUSED the owner forgets a note in Settings while memory is paused: it is forgotten then, and is not back when memory is on again', async () => {
  const bot = await make('Door fixture settings paused', 'no-limits', 'memcoreseen');
  const saved = await turnOf(bot, [save('The fixture keeps bronze capstans.', 'door-settings-p1'), save('The fixture keeps pewter windlasses.', 'door-settings-p2')]);
  const act = (body: unknown) => api('POST', '/api/memory/action', body);
  let set: number[] = [], forgot: Awaited<ReturnType<typeof act>> | undefined, listed: Awaited<ReturnType<typeof act>> | undefined;
  try { set = [(await act({ action: 'configure', mode: 'paused' })).status]; forgot = await act({ action: 'notes-forget', noteIds: [saved.calls[0]?.result?.noteId ?? 'none'] }); listed = await act({ action: 'notes-list', botId: bot.id }); }
  finally { set.push((await act({ action: 'configure', mode: 'active' })).status); }
  const after = await turnOf(bot, [find('bronze capstans')]);
  expect({ unsettled, set, forgot: [forgot?.status, forgot?.body.notes], listed: [listed?.status, ...(listed?.body.notes ?? []).map((note: any) => note.text)], after: ['Door turn', 'bronze capstans', 'pewter windlasses'].map(words => after.prompt.includes(words)), found: texts(after.calls[0]) })
    .toEqual({ unsettled: 0, set: [200, 200], forgot: [200, 1], listed: [200, 'The fixture keeps pewter windlasses.'], after: [true, false, true], found: [] });
}, 300000);

it('W-SETTINGS-HISTORY a corrected note stays in the Settings list as history, marked replaced; the list pages newest first; the owner forgets the old words there', async () => {
  const bot = await make('Door fixture settings history', 'no-limits', 'memcoreseen');
  const first = await turnOf(bot, [save('The fixture keeps jade capstans.', 'door-settings-h1')]), old = first.calls[0]?.result?.noteId ?? 'none';
  await turnOf(bot, [save('The fixture keeps onyx bollards.', 'door-settings-h2', old)]);
  const list = async (more: object = {}) => { const answer = await api('POST', '/api/memory/action', { action: 'notes-list', botId: bot.id, ...more });
    return { rows: [answer.status, ...(answer.body.notes ?? []).map((note: any) => `${note.state} ${note.text}`)], before: answer.body.before as number | undefined }; };
  const all = await list(), page1 = await list({ limit: 1 }), page2 = await list({ limit: 1, before: page1.before ?? 1 });
  const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [old] });
  const left = await list(), after = await turnOf(bot), file = coreBytes();
  expect({ unsettled, all: all.rows, pages: [page1.rows, typeof page1.before, page2.rows, typeof page2.before], forgot: [forgot.status, forgot.body.notes], left: left.rows,
    after: ['Door turn', 'onyx bollards', 'jade capstans'].map(words => after.prompt.includes(words)), inFile: [file.includes('jade capstans'), file.includes('onyx bollards')] })
    .toEqual({ unsettled: 0, all: [200, 'active The fixture keeps onyx bollards.', 'replaced The fixture keeps jade capstans.'],
      pages: [[200, 'active The fixture keeps onyx bollards.'], 'number', [200, 'replaced The fixture keeps jade capstans.'], 'undefined'], forgot: [200, 1],
      left: [200, 'active The fixture keeps onyx bollards.'], after: [true, true, false], inFile: [false, true] });
}, 300000);
}

// Rows added by r16: the memory_forget TOOL (DESIGN-MEMRAW-1025 section 6 "In an owner chat the bot does it itself", section 7 "owner-only tools
// do not exist on a shared audience"). The shipped openai-compat driver starts the turn's own memory mount through its relay
// (server/index.ts memoryIntegration -> the driver's mount relay -> drivers/memory-proxy.ts, a real child process), lists its tools in the request
// it sends the model, and runs the tool the model asks for. The model's side here asks for one tool; the row reads what the driver listed and
// what it handed the model back as that tool's answer.
type FluxRequest = { calls: Call[]; sent: string; asked?: string };
const askTool = (tool: string, args: unknown) => [{ tool, arguments: args }];
/** [memory_search is listed, memory_forget is listed] in the turn's first request: the first is each row's own control that the mount is up. */
const offers = (requests: FluxRequest[]) => { let names: string[] = []; try { names = (JSON.parse(requests[0]?.sent ?? '{}').tools ?? []).map((tool: any) => String(tool?.function?.name ?? '')); } catch { /* not a request */ } return ['memory_search', 'memory_forget'].map(tool => names.some(name => name.endsWith(tool))); };
/** What the driver handed the model as the answer of the tool it asked for (the tool message of the turn's next request), parsed when it is JSON. */
const answered = (requests: FluxRequest[]) => { for (const request of requests.slice(1)) { try { const said = (JSON.parse(request.sent).messages ?? []).filter((message: any) => message?.role === 'tool').pop()?.content; if (said !== undefined) { try { const whole = JSON.parse(String(said)); try { return typeof whole?.result === 'string' ? { ...whole, result: JSON.parse(whole.result) } : whole; } catch { return whole; } } catch { return String(said); } } } catch { /* not a request */ } } return undefined; };
/** One line to a Flux bot whose model asks for one tool: every request the driver sent for it. `post` sends the line (the owner's, a room's, or an unproven one). */
async function toolTurn(bot: Bot, plan: unknown[], post: () => Promise<number>): Promise<{ sent: number; requests: FluxRequest[] }> {
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify(plan));
  const before = fluxSent().length, busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  const sent = await post();
  if (sent === 202) { await expect.poll(() => fluxSent().length, { timeout: 60000 }).toBeGreaterThan(before); for (const until = Date.now() + 60000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100)); unsettled += await busy() ? 1 : 0; }
  return { sent, requests: fluxSent().slice(before) as FluxRequest[] };
}
// the same place on disk: Windows names have no letter case, and the server holds its data folder in lower case there
const placeOf = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
const ownerLine = (bot: Bot) => async () => (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
const fluxSave = async (bot: Bot, words: string, key: string) => (await fluxTurn(bot, bot.threadId, `Door turn ${++turn}.`, [save(`The fixture keeps ${words}.`, key)]))[0]?.calls[0];
const fluxFind = async (bot: Bot, words: string) => texts((await fluxTurn(bot, bot.threadId, `Door turn ${++turn}.`, [find(words)]))[0]?.calls[0]);

if (group === 'Tools') {
it("W-TOOL-FORGET the owner's own turn is offered memory_forget on its memory mount, and the model's call forgets the note: no later search or byte of the file holds it", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture tool forget', 'no-limits', 'memcoreflux');
  const saved = await fluxSave(bot, 'saffron bellows', 'door-tool-forget');
  const inFileBefore = coreBytes().includes('saffron bellows');
  const before = await shownOf(bot);
  const forgot = await toolTurn(bot, askTool('memory_forget', { noteIds: [saved?.result?.noteId ?? 'none'] }), ownerLine(bot));
  // FORGETFLUX R1: on Flux the forget runs (base 175a21854e: MEMORY_FORGET_OUTSIDE_TURN, note kept).
  const ended = await forgetReply(bot, forgot, before);
  expect({ unsettled, saved: saved?.status, inFileBefore, sent: forgot.sent, offers: offers(forgot.requests), after: await fluxFind(bot, 'saffron bellows'), inFileAfter: coreBytes().includes('saffron bellows'), ended })
    .toEqual({ unsettled: 0, saved: 200, inFileBefore: true, sent: 202, offers: [true, true], after: [], inFileAfter: false, ended: REPLIED });
}, 300000);

// r48 W-R1-KINDS (FABLE :14234 HIGH 2, DESIGN-FORGETFLUX-1026 section 6): R1 names three drivers whose tools Murage runs itself; the openai-compat
// row is W-TOOL-FORGET. The same owner forget by note id on grok and on minimax, each the shipped driver against the same fake address. RED on base
// 175a21854e (the own mount call is marked outside: MEMORY_FORGET_OUTSIDE_TURN, the note kept); mutant: that kind removed from the list.
it.each([['grok', 'memcoregrok', 'mauve bellows'], ['minimax', 'memcoreminimax', 'teal bellows']] as const)('W-R1-KINDS on %s the owner\'s own turn\'s memory_forget by note id forgets the note and answers', async (_kind, instanceId, words) => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make(`Door fixture kinds ${instanceId}`, 'no-limits', instanceId);
  const saved = await fluxSave(bot, words, `door-kinds-${instanceId}`);
  const inFileBefore = coreBytes().includes(words);
  const before = await shownOf(bot);
  const forgot = await toolTurn(bot, askTool('memory_forget', { noteIds: [saved?.result?.noteId ?? 'none'] }), ownerLine(bot));
  const ended = await forgetReply(bot, forgot, before);
  expect({ unsettled, saved: saved?.status, inFileBefore, sent: forgot.sent, offers: offers(forgot.requests), after: await fluxFind(bot, words), inFileAfter: coreBytes().includes(words), ended })
    .toEqual({ unsettled: 0, saved: 200, inFileBefore: true, sent: 202, offers: [true, true], after: [], inFileAfter: false, ended: REPLIED });
}, 300000);

it.each(['both', 'first refused', 'last refused', 'missing id'])('W-TWO-RECEIPTS %s keeps every result without replaying the calls', async mode => {
  const bot = await make('Door fixture receipts ' + mode, 'no-limits', 'memcoreflux');
  const first = await fluxSave(bot, 'copper marbles', 'door-copper-' + bot.id);
  const second = await fluxSave(bot, 'linen marbles', 'door-linen-' + bot.id);
  expect([first?.status, second?.status]).toEqual([200, 200]);
  const batch = [mode === 'first refused' ? { phrase: 'x' } : mode === 'missing id' ? { noteIds: ['absent'] } : { noteIds: [first?.result.noteId] },
    mode === 'last refused' ? { phrase: 'x' } : { noteIds: [second?.result.noteId] }];
  const requests = await fluxTurn(bot, bot.threadId, 'Remove the selected notes.', [{ tool: 'memory_forget', batch }]);
  expect(requests).toHaveLength(2);
  const finish = JSON.parse(requests[1]!.sent);
  expect(finish.messages.map((m: { role: string }) => m.role)).toEqual(['user']);
  expect(requests[1]!.sent).not.toMatch(/marbles|call_door|Remove the selected/);
  const line = finish.messages[0].content;
  expect([line.match(/memory_forget removed 1 note/g)?.length, line.includes('Do not claim success'), line.includes('Refused: 1')])
    .toEqual([mode === 'both' ? 2 : 1, mode.endsWith('refused'), mode === 'missing id']);
}, 300000);

async function forgetDuringSearch(bot: Bot, text: string, selection: object, notes: number) {
  const file = (name: string) => join(fixture.info.dataDir, name);
  for (const name of ['memcoreflux-open', 'memcoreflux-hold.waiting']) rmSync(file(name), { force: true });
  const before = fluxSent().length;
  writeFileSync(file('memcore-door-plan.json'), JSON.stringify([{tool:'memory_search', arguments:{query:'zz-none'}, arm:true}]));
  expect((await api('POST', '/api/bots/'+bot.id+'/messages', {threadId:bot.threadId,text})).status).toBe(202);
  try {
    await expect.poll(() => existsSync(file('memcoreflux-hold.waiting')), {timeout:60000}).toBe(true);
    const forgot = await api('POST', '/api/memory/action', {action:'notes-forget', ...selection, idempotencyKey:Date.now()+'-held-search'});
    expect([forgot.status, forgot.body.notes]).toEqual([200, notes]);
  } finally { writeFileSync(file('memcoreflux-open'), '1'); }
  await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((b:any) => b.id === bot.id)?.busy, {timeout:60000}).toBe(false);
  rmSync(file('memcoreflux-open'), {force:true});
  return fluxSent().slice(before);
}

it.each(['Settings', 'tool', 'other bot note'])('W-NOTEBOOK-ONLY %s removes a phrase from the running answer', async route => {
  const bot = await make('Door fixture notebook only ' + route, 'no-limits', 'memcoreflux');
  const path = '/api/bots/'+bot.id+'/memory', phrase = 'ochre compasses';
  const saved = route === 'other bot note'
    ? await fluxSave(await make('Door fixture other supplies', 'no-limits', 'memcoreflux'), phrase, 'door-other-supplies') : undefined;
  if (route === 'other bot note') expect(saved?.status).toBe(200);
  const baseRevision = (await api('GET', path)).body.revision;
  expect((await api('PUT', path, {baseRevision,text:'The fixture keeps '+phrase+'.\nOther supplies.\n'})).status).toBe(200);
  const requests = route === 'other bot note' ? await forgetDuringSearch(bot, 'Check the supplies.', {noteIds:[saved?.result.noteId]}, 1)
    : route === 'Settings' ? await forgetDuringSearch(bot, 'Check the supplies.', {phrase}, 0)
    : await fluxTurn(bot, bot.threadId, 'Remove the selected phrase.', askTool('memory_forget', {phrase}));
  expect(requests).toHaveLength(2);
  expect(requests[0]!.sent).toContain(phrase);
  expect(readFileSync(join(fixture.info.dataDir,'workspaces',bot.id,'MEMORY.md'),'utf8').trim()).toBe('Other supplies.');
  expect(requests[1]!.sent.includes(phrase)).toBe(false);
  const finish = JSON.parse(requests[1]!.sent);
  expect([finish.messages.map((m: {role:string}) => m.role), finish.tools, finish.metadata?.flux_memory]).toEqual([['user'], undefined, undefined]);
}, 300000);

// W-H76-ROUND (MAIN-RULING H76-FORGET :32009): an HTTP chat driver sends the whole conversation again at every tool round, so its first
// provider response confirms nothing for the next round. A note in the turn's prompt; the first answer is in (a tool call); the note is
// forgotten (screen: Memory screen by id; words: a Forget by words; bot: the bot's own memory_forget by id in the owner's turn); then the
// next round. No later request may carry the note's words. RED on 983896654f (H76 openai-chat.ts onResponse -> onEngineWrite, the round's
// memory check skipped); mutant: that call restored.
it.each([['screen', 'quince lanterns'], ['words', 'sorrel lanterns'], ['bot', 'wicker lanterns']] as const)('W-H76-ROUND %s: a note forgotten after the first provider response is in no later request of the turn', async (kind, words) => {
  const bot = await make(`Door fixture round ${kind}`, 'no-limits', 'memcoreflux'), file = (name: string) => join(fixture.info.dataDir, name);
  const saved = await fluxSave(bot, words, `door-round-${kind}`), noteIds = [saved?.result?.noteId ?? 'none'];
  for (const name of ['memcoreflux-open', 'memcoreflux-hold', 'memcoreflux-hold.waiting']) rmSync(file(name), { force: true });
  const before = fluxSent().length;
  let forgot = 0;
  if (kind === 'bot') await toolTurn(bot, askTool('memory_forget', { noteIds }), ownerLine(bot));
  else {
    // the model's first answer asks for a search; the turn's NEXT request (the tool round) is held at the spend gate, ahead of its write fence
    writeFileSync(file('memcore-door-plan.json'), JSON.stringify([{ tool: 'memory_search', arguments: { query: 'zz-none' }, arm: true }]));
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status).toBe(202);
    await expect.poll(() => existsSync(file('memcoreflux-hold.waiting')), { timeout: 60000 }).toBe(true);
    const forgetting = api('POST', '/api/memory/action', kind === 'screen' ? { action: 'notes-forget', noteIds } : { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-round` });
    // a forget that first stops the asking turn may wait for it; the round is let go once the forget answered or after 10 s
    await Promise.race([forgetting, new Promise(resolve => setTimeout(resolve, 10000))]);
    writeFileSync(file('memcoreflux-open'), '1');
    forgot = (await forgetting).status;
    const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
    await expect.poll(busy, { timeout: 60000 }).toBe(false);
    rmSync(file('memcoreflux-open'), { force: true });
  }
  await new Promise(resolve => setTimeout(resolve, 500)); // a late request of the turn would land here and is counted below
  const requests = fluxSent().slice(before) as FluxRequest[];
  const replies = requests.slice(1).map(request => JSON.parse(request.sent));
  expect({ unsettled, saved: saved?.status, forgot: kind === 'bot' ? 200 : forgot, inFirst: requests[0]?.sent.includes(words), leaked: requests.slice(1).filter(request => request.sent.includes(words)).length, after: await fluxFind(bot, words) })
    .toEqual({ unsettled: 0, saved: 200, forgot: 200, inFirst: true, leaked: 0, after: [] });
  expect(replies.map(body => [body.messages.map((m: any) => m.role), body.tools, body.metadata?.flux_memory]))
    .toEqual([[['user'], undefined, undefined]]);
  if (kind === 'bot') expect(replies[0].messages[0].content).toContain('memory_forget removed 1');
}, 300000);

// r49 W-R1-CUSTOM (FABLE :14234/:14286 HIGH 2, DESIGN-FORGETFLUX-1026 section 6): R1 exempts only an OWN mount's call. A custom server the owner
// added (a real stdio MCP server, POST /api/mcp/servers, mounted on the Flux turn by index.ts customIntegrations) is still outside: the owner's turn
// that called its tool is then refused memory_forget (MEMORY_FORGET_OUTSIDE_TURN) and the note is kept. A guard (green on base); mutant: part 3
// exempts every stamped server (the ownServer check dropped) -> the note is gone.
const CUSTOM_MCP = `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => { let request; try { request = JSON.parse(line); } catch { return; } if (request.id === undefined) return;
  const result = request.method === 'initialize' ? { protocolVersion: request.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'door-custom', version: '1' } }
    : request.method === 'tools/list' ? { tools: [{ name: 'fixture_echo', description: 'Says the words back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] }
    : request.method === 'tools/call' ? { content: [{ type: 'text', text: 'fixture echo' }] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + String.fromCharCode(10)); });
`;
/** Every tool answer the driver handed the model in the turn (the tool messages of its last request), JSON parsed where it is JSON. */
const toolAnswers = (requests: FluxRequest[]) => { try { return (JSON.parse(requests.at(-1)?.sent ?? '{}').messages ?? []).filter((message: any) => message?.role === 'tool').map((message: any) => { try { return JSON.parse(String(message.content)); } catch { return String(message.content); } }); } catch { return []; } };
it("W-R1-CUSTOM a Flux owner turn that called a custom server's tool is refused memory_forget (MEMORY_FORGET_OUTSIDE_TURN): the note is kept", async () => {
  const script = join(fixture.info.dataDir, 'door-custom-mcp.mjs'); writeFileSync(script, CUSTOM_MCP);
  // a new server starts off; the owner switches it on (mcp-registry.ts: a new entry is enabled only by the owner's own toggle)
  const added = [(await api('POST', '/api/mcp/servers', { name: 'doorcustom', command: process.execPath, args: [script] })).status, (await api('PATCH', '/api/mcp/servers/doorcustom', { enabled: true })).status];
  try {
    const bot = await make('Door fixture custom server', 'no-limits', 'memcoreflux');
    const mounts = (await api('GET', `/api/bots/${bot.id}/mcp-servers`)).body; // control: the server starts on this bot's owner turns
    const saved = await fluxSave(bot, 'umber bellows', 'door-custom');
    const forgot = await toolTurn(bot, [...askTool('fixture_echo', { text: 'fixture' }), ...askTool('memory_forget', { noteIds: [saved?.result?.noteId ?? 'none'] })], ownerLine(bot));
    const codeOf = (said: any): string => { if (typeof said?.result === 'string') { try { return codeOf(JSON.parse(said.result)); } catch { return said.result.slice(0, 40); } } return typeof said === 'string' ? said.slice(0, 40) : String(said?.error ?? '').split(':')[0]; };
    const answers = toolAnswers(forgot.requests).map(codeOf);
    expect({ unsettled, added, mounts, saved: saved?.status, sent: forgot.sent, asked: forgot.requests.map(request => request.asked ?? null), answers, after: await fluxFind(bot, 'umber bellows'), inFile: coreBytes().includes('umber bellows') })
      .toEqual({ unsettled: 0, added: [201, 200], mounts: { servers: [{ name: 'doorcustom', enabled: true, on: true }] }, saved: 200, sent: 202, asked: ['doorcustom_fixture_echo', 'murage_memory_memory_forget', null], answers: ['fixture echo', 'MEMORY_FORGET_OUTSIDE_TURN'], after: ['The fixture keeps umber bellows.'], inFile: true });
  } finally { await api('DELETE', '/api/mcp/servers/doorcustom'); }
}, 300000);

// r22 (Opus self-review High on 7bced5a5e4; q1025-memraw-forget): with the 1.0.25 core on, the owner's typed turn is offered memory_forget with
// the arguments the core door takes (noteIds | phrase, server/memcore/door.ts), not the 1.0.24 words/handle/id entry the door refuses. Entry: the
// Flux driver's first model request on a booted server. Base 7bced5a5e4 listed {words, handle, id, version}.
it('W-TOOL-FORGET-LISTING the core-on owner turn lists memory_forget with noteIds and phrase, the arguments the core door takes', async () => {
  const bot = await make('Door fixture tool forget listing', 'no-limits', 'memcoreflux');
  const turn1 = await toolTurn(bot, [], ownerLine(bot));
  let listed: string[] = [];
  try { listed = Object.keys((JSON.parse(turn1.requests[0]?.sent ?? '{}').tools ?? []).find((tool: any) => String(tool?.function?.name ?? '').endsWith('memory_forget'))?.function?.parameters?.properties ?? {}).sort(); } catch { /* not a request */ }
  expect({ unsettled, sent: turn1.sent, listed }).toEqual({ unsettled: 0, sent: 202, listed: ['noteIds', 'phrase'] });
}, 300000);


// NOT A WITNESS of r16 (it is green on the round base): the route's own refusal of a forget from a line that is not proven to be the owner's
// typed one. It is the second gate behind the mount's offer. The offer itself on such a line is NOT driven here: its memory mount cannot start
// in the network-none test container ("The murage-memory tools could not start"), so there is no listing to read (CHECKLIST.md OPEN).
it("PIN-FORGET-UNTYPED a forget sent by a line in the bot's own chat that is not proven to be the owner's typed one is refused by the route and removes nothing", async () => {
  const bot = await make('Door fixture forget untyped', 'no-limits', 'memcoreseen');
  const [saved] = await run(bot, [save('The fixture keeps pewter bellows.', 'door-forget-untyped')]);
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { noteIds: [saved?.result?.noteId ?? 'none'] } }]));
  const copy = join(fixture.info.dataDir, "backups", "projects-before-1.0.26");
  const file = join(copy, "project-updates.json");
  mkdirSync(copy, { recursive: true, mode: 0o700 });
  writeFileSync(file, "{}\n");
  const before = results().length;
  const sent = (await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ threadId: bot.threadId, text: `Door turn ${++turn}.` }) })).status;
  if (sent === 202) await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  const forgot = results()[before]?.calls[0];
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
  const [alone] = await run(bot, [find('pewter bellows')]);
  expect({ unsettled, saved: saved?.status, sent, forgot: forgot?.status, error: forgot?.result?.error, alone: texts(alone) })
    .toEqual({ unsettled: 0, saved: 200, sent: 202, forgot: 403, error: 'MEMORY_FORGET_OWNER_ONLY', alone: ['The fixture keeps pewter bellows.'] });
  try {
    expect(existsSync(file) && readFileSync(file, "utf8"), "the untyped tool refusal preserves the copy bytes").toBe("{}\n");
  } finally { rmSync(file, { force: true }); }
}, 240000);

it('W-TOOL-FORGET-PAUSED with memory paused the owner turn is not offered memory_forget, and memory_search answers in plain words that memory is paused or off; the note is back with the mode', async () => {
  const bot = await make('Door fixture tool forget paused', 'no-limits', 'memcoreflux');
  const set = async (to: string) => (await api('POST', '/api/memory/action', { action: 'configure', mode: to })).status;
  const saved = await fluxSave(bot, 'umber bellows', 'door-tool-paused');
  let forgot = { sent: 0, requests: [] as FluxRequest[] }, searched = forgot; const status: number[] = [];
  try { status.push(await set('paused')); forgot = await toolTurn(bot, askTool('memory_forget', { noteIds: [saved?.result?.noteId ?? 'none'] }), ownerLine(bot)); searched = await toolTurn(bot, askTool('memory_search', { query: 'umber bellows' }), ownerLine(bot)); } finally { status.push(await set('active')); }
  expect({ unsettled, saved: saved?.status, set: status, offers: offers(forgot.requests), removed: (answered(forgot.requests) as any)?.notes, searchOffers: offers(searched.requests), search: answered(searched.requests), after: await fluxFind(bot, 'umber bellows') })
    .toEqual({ unsettled: 0, saved: 200, set: [200, 200], offers: [true, false], removed: undefined, searchOffers: [true, false],
      search: { ok: false, result: 'Memory is paused or off: this tool did nothing and returned nothing. Tell the owner; they can turn memory on in Settings.' }, after: ['The fixture keeps umber bellows.'] });
}, 300000);
}

// OPEN A (r18). The dispatch marks the memory mount of the owner's own typed line, and of no other line, as offered memory_forget (server/index.ts
// memoryIntegration(..., directOwnerAudience && directHumanInput !== undefined) -> MURAGE_MEMORY_FORGET in the mount's environment; the spawned proxy
// lists and runs the tool only with it, which W-TOOL-FORGET and W-TOOL-FORGET-ROOM read off a real proxy's listing). A line that is not the owner's
// typed one is never the owner's turn for host power either (harness/power-owner-adapter.ts, index.ts hostPowerOwner), so a real engine starts its
// mounts inside the guest wrap, which cannot start in the network-none test container: there is no listing to read on such a line. This row reads
// one step earlier, at the driver boundary: the environment the dispatch handed the engine for this turn's memory mount. Legs: a routine the owner
// runs by hand (owner audience, not typed) and a line in the bot's own chat not proven to be the owner's (sent unattended: no typed input either). Controls: the
// owner's typed line before and after, on the same bot.
const MOUNT = [{ mount: true }] as unknown as Array<{ route: string; body: unknown }>;
const handed = (call: Call | undefined) => [call?.result?.proxy, call?.result?.memcore, call?.result?.forget];
if (group === 'Tools') {
it("W-TOOL-FORGET-NOT-TYPED the memory mount the dispatch hands a routine run and an unproven line is not marked for memory_forget; the owner's typed line's mount is", async () => {
  const bot = await make('Door fixture forget offer', 'no-limits', 'memcoreseen');
  const typed = handed((await run(bot, MOUNT))[0]);
  const waitFor = async (before: number) => { await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1); return handed(results()[before]?.calls[0]); };
  const idle = async () => { const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true; for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100)); unsettled += await busy() ? 1 : 0; };
  const created = await api('POST', '/api/routines', { name: 'Door routine', prompt: `Door turn ${++turn}.`, botId: bot.id, enabled: false, schedule: { type: 'interval', everyMinutes: 30, anchorAt: Date.now() } });
  let before = results().length;
  const ran = (await api('POST', `/api/routines/${created.body.routine?.id}/run`, {})).status;
  const routine = ran === 201 ? await waitFor(before) : [];
  await idle();
  before = results().length;
  const sent = (await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ threadId: bot.threadId, text: `Door turn ${++turn}.` }) })).status;
  const unproven = sent === 202 ? await waitFor(before) : [];
  await idle();
  expect({ unsettled, typed, ran, routine, sent, unproven, again: handed((await run(bot, MOUNT))[0]) })
    .toEqual({ unsettled: 0, typed: [true, '1', '1'], ran: 201, routine: [true, '1', null], sent: 202, unproven: [true, '1', null], again: [true, '1', '1'] });
}, 300000);
}

// OPEN D, part (r18): forget by EXACT PHRASE, the notes side (DESIGN-MEMRAW-1025 section 6 unit (d); DECISIONS D29). memory_forget and the Settings
// forget take a phrase instead of note ids: every note whose text holds it, case and spacing as given, goes the way a named note goes. The tool's
// forget is bound to the calling bot and the places its reader reads; the owner's Settings forget is not. Chat messages that hold the phrase are
// changed to "[forgotten]" by the same forget since q1025-memraw-forget (D2) and counted (messages); "messages" stays pending because a turn already running may write the phrase again (step 7, not built). A replay sweeps the chats again. Paths: the tool rows as W-TOOL-FORGET (owner line -> the shipped openai-compat
// driver -> the spawned memory proxy -> the forget route -> the door); the Settings row as W-SETTINGS-FORGET (owner POST /api/memory/action).
const phraseForget = (bot: Bot, args: unknown) => toolTurn(bot, askTool('memory_forget', args), ownerLine(bot));
/** The tool answer reaches the model, its reply is stored once and the chat has no new stopped line. */
const shownOf = async (bot: Bot) => JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body);
const forgetReply = async (bot: Bot, forgot: { requests: FluxRequest[] }, before: string) => { const now = await shownOf(bot);
  return [forgot.requests.length, now.split('Flux door reply.').length - before.split('Flux door reply.').length, now.split('stopped this turn').length > before.split('stopped this turn').length]; };
const REPLIED = [2, 1, false];
if (group === 'Tools') {
it('W-PHRASE-TOOL memory_forget with an exact phrase removes every note of the bot that holds it and no other; the same phrase in another case removes nothing', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture phrase tool', 'no-limits', 'memcoreflux');
  const saved = [await fluxSave(bot, 'cobalt thimbles in the loft', 'door-phrase-t1'), await fluxSave(bot, 'two spare cobalt thimbles', 'door-phrase-t2'), await fluxSave(bot, 'cobalt ferrules', 'door-phrase-t3')].map(call => call?.status);
  const inFileBefore = coreBytes().includes('cobalt thimbles');
  const casedBefore = await shownOf(bot), cased = await phraseForget(bot, { phrase: 'Cobalt Thimbles' }), casedEnded = await forgetReply(bot, cased, casedBefore);
  const kept = (await fluxFind(bot, 'cobalt')).sort();
  // The tool can report the deletion and the model answers once.
  const before = await shownOf(bot), forgot = await phraseForget(bot, { phrase: 'cobalt thimbles' }), ended = await forgetReply(bot, forgot, before);
  expect({ unsettled, saved, inFileBefore, casedEnded, kept, sent: forgot.sent, offers: offers(forgot.requests), after: await fluxFind(bot, 'cobalt'), inFileAfter: coreBytes().includes('cobalt thimbles'), ended })
    .toEqual({ unsettled: 0, saved: [200, 200, 200], inFileBefore: true, casedEnded: REPLIED, kept: ['The fixture keeps cobalt ferrules.', 'The fixture keeps cobalt thimbles in the loft.', 'The fixture keeps two spare cobalt thimbles.'],
      sent: 202, offers: [true, true], after: ['The fixture keeps cobalt ferrules.'], inFileAfter: false, ended: REPLIED });
}, 300000);
}

// r49 W-R2-PHRASE N=10 (DESIGN-FORGETFLUX-1026 section 6, FABLE :14286 HIGH 2): the Flux owner turn's memory_forget by phrase with ten notes
// holding it. (a) all ten are gone (search and file bytes), (b) the stored result of that call counts ten (memcore forget_replay, the newest row:
// the proxy mints the call's key), (c) the asking turn ended once. RED on base 175a21854e at (a) (MEMORY_FORGET_OUTSIDE_TURN, notes kept).
// Mutants: stopBot handed no `done` -> (a); the release wait skipped -> (a); NOOP (stored, nothing deleted) -> (a); DROP (deleted, not stored) -> (b).
const newestForget = () => { const db = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'), { readOnly: true });
  try { return db.prepare('SELECT notes, entries, refused FROM forget_replay ORDER BY at DESC LIMIT 1').all().map((row: any) => [Number(row.notes), Number(row.entries), Number(row.refused)]); } finally { db.close(); } };
if (group === 'Tools') {
it('W-R2-PHRASE N=10 a Flux owner turn\'s memory_forget by phrase removes all ten notes that hold it, stores what it removed, and answers once', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture phrase ten', 'no-limits', 'memcoreflux');
  const saved: Array<number | undefined> = [];
  for (let n = 1; n <= 10; n++) saved.push((await fluxSave(bot, `garnet thimbles number ${n}`, `door-ten-${n}`))?.status);
  const other = (await fluxSave(bot, 'garnet ferrules', 'door-ten-other'))?.status;
  const inFileBefore = coreBytes().includes('garnet thimbles'), storedBefore = newestForget();
  const before = await shownOf(bot), forgot = await phraseForget(bot, { phrase: 'garnet thimbles' }), ended = await forgetReply(bot, forgot, before);
  expect({ unsettled, saved, other, inFileBefore, sent: forgot.sent, after: await fluxFind(bot, 'garnet'), inFileAfter: coreBytes().includes('garnet thimbles'), stored: newestForget(), changed: JSON.stringify(newestForget()) !== JSON.stringify(storedBefore), ended })
    .toEqual({ unsettled: 0, saved: Array(10).fill(200), other: 200, inFileBefore: true, sent: 202, after: ['The fixture keeps garnet ferrules.'], inFileAfter: false, stored: [[10, 10, 0]], changed: true, ended: REPLIED });
}, 300000);

// r49 W-R2-TWO-RUNS (DESIGN-FORGETFLUX-1026 section 6, FABLE :14286 HIGH 2): the bot has a turn open in its second chat (the model's answer held,
// FLUX_FIXTURE `wait`) when the owner's memory_forget by phrase is asked in its first chat. The other chat lacks owner proof. The note
// is gone (search and bytes), the stored result counts it, the asker answers once, and the other chat shows "Stopped by you".
// Mutant: stopBotEverywhere skips the whole bot once one of its runs is in `done` -> the other turn is still live: 409, (a).
it('W-R2-TWO-RUNS a phrase forget keeps the asker and stops the other unproven turn before removing the note', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture two runs', 'no-limits', 'memcoreflux'), file = (name: string) => join(fixture.info.dataDir, name);
  const second = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: 'Door fixture two runs second chat' })).body.task?.threadId as string;
  const saved = (await fluxSave(bot, 'jade thimbles', 'door-two-runs'))?.status;
  for (const name of ['memcoreflux-model-open', 'memcoreflux-model.waiting']) rmSync(file(name), { force: true });
  writeFileSync(file('memcore-door-plan.json'), JSON.stringify([{ ...askTool('memory_search', { query: 'jade' })[0], wait: true }]));
  const otherShown = async () => JSON.stringify((await api('GET', `/api/threads/${second}/messages?limit=100`)).body);
  const held = (await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ threadId: second, text: 'Held two-runs turn.' }),
  })).status;
  try {
    await expect.poll(() => existsSync(file('memcoreflux-model.waiting')), { timeout: 60000 }).toBe(true);
    const storedBefore = newestForget(), otherBefore = await otherShown();
    const before = await shownOf(bot), forgot = await phraseForget(bot, { phrase: 'jade thimbles' }), ended = await forgetReply(bot, forgot, before);
    const other = await otherShown(), busy = (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
    // Read the owner's Settings list without starting another turn.
    const after = ((await api('POST', '/api/memory/action', { action: 'notes-list', botId: bot.id })).body.notes ?? []).map((note: any) => String(note.text));
    expect({ unsettled, saved, held, sent: forgot.sent, after, inFile: coreBytes().includes('jade thimbles'), stored: newestForget(), changed: JSON.stringify(newestForget()) !== JSON.stringify(storedBefore), ended,
      otherStopped: other.split('Stopped by you').length > otherBefore.split('Stopped by you').length, busy })
      .toEqual({ unsettled: 0, saved: 200, held: 202, sent: 202, after: [], inFile: false, stored: [[1, 1, 0]], changed: true, ended: REPLIED, otherStopped: true, busy: false });
  } finally { writeFileSync(file('memcoreflux-model-open'), '1'); }
}, 300000);

it("W-PHRASE-OTHER-BOT a bot's phrase forget does not name another bot's note that holds the same phrase: that note is still found by its own bot", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture phrase own', 'no-limits', 'memcoreflux'), other = await make('Door fixture phrase other', 'no-limits', 'memcoreflux');
  const saved = [(await fluxSave(bot, 'violet thimbles', 'door-phrase-o1'))?.status, (await fluxSave(other, 'violet thimbles as well', 'door-phrase-o2'))?.status];
  const before = await shownOf(bot), forgot = await phraseForget(bot, { phrase: 'violet thimbles' }), ended = await forgetReply(bot, forgot, before);
  expect({ unsettled, saved, sent: forgot.sent, ended, mine: await fluxFind(bot, 'violet thimbles'), theirs: await fluxFind(other, 'violet thimbles'), inFile: coreBytes().includes('violet thimbles') })
    .toEqual({ unsettled: 0, saved: [200, 200], sent: 202, ended: REPLIED, mine: [], theirs: ['The fixture keeps violet thimbles as well.'], inFile: true });
}, 300000);

it('W-PHRASE-SETTINGS the Settings forget takes an exact phrase and removes the notes of every bot that hold it; ids together with a phrase, a phrase under 3 characters and neither are refused and remove nothing', async () => {
  const bot = await make('Door fixture phrase settings', 'no-limits', 'memcoreflux'), other = await make('Door fixture phrase settings other', 'no-limits', 'memcoreflux');
  const first = await fluxSave(bot, 'amber thimbles', 'door-phrase-s1');
  const saved = [first?.status, (await fluxSave(bot, 'amber grommets', 'door-phrase-s2'))?.status, (await fluxSave(other, 'a box of amber thimbles', 'door-phrase-s3'))?.status];
  const act = (body: unknown) => api('POST', '/api/memory/action', body);
  const listed = async () => (await Promise.all([bot, other].map(async one => ((await act({ action: 'notes-list', botId: one.id })).body.notes ?? []).map((note: any) => String(note.text)).sort()))).flat();
  const refused = [(await act({ action: 'notes-forget', noteIds: [first?.result?.noteId ?? 'none'], phrase: 'amber thimbles', idempotencyKey: `${Date.now()}-door-ps-both` })).status, (await act({ action: 'notes-forget', phrase: 'am', idempotencyKey: `${Date.now()}-door-ps-short` })).status, (await act({ action: 'notes-forget', phrase: ' am ', idempotencyKey: `${Date.now()}-door-ps-blank` })).status, (await act({ action: 'notes-forget', phrase: 'amber '.repeat(43), idempotencyKey: `${Date.now()}-door-ps-long` })).status, (await act({ action: 'notes-forget' })).status];
  const before = await listed(), inFileBefore = coreBytes().includes('amber thimbles');
  const cased = await act({ action: 'notes-forget', phrase: 'Amber thimbles', idempotencyKey: `${Date.now()}-door-ps-cased` }), forgot = await act({ action: 'notes-forget', phrase: 'amber thimbles', idempotencyKey: `${Date.now()}-door-ps-forgot` }), again = await act({ action: 'notes-forget', phrase: 'amber thimbles', idempotencyKey: `${Date.now()}-door-ps-again` });
  const told = (answer: Awaited<ReturnType<typeof act>>) => [answer.status, answer.body.notes, answer.body.stored, answer.body.done, answer.body.pending, JSON.stringify(answer.body).includes('thimbles')];
  expect({ unsettled, saved, refused, before, inFileBefore, cased: told(cased), forgot: told(forgot), again: told(again), after: await listed(), inFileAfter: coreBytes().includes('amber thimbles') })
    .toEqual({ unsettled: 0, saved: [200, 200, 200], refused: [400, 400, 400, 400, 400], before: ['The fixture keeps amber grommets.', 'The fixture keeps amber thimbles.', 'The fixture keeps a box of amber thimbles.'], inFileBefore: true,
      cased: [200, 0, true, false, ['engine-sessions', 'messages', 'legacy-copy'], false], forgot: [200, 2, true, false, ['engine-sessions', 'messages', 'legacy-copy'], false], again: [200, 0, true, false, ['engine-sessions', 'messages', 'legacy-copy'], false],
      after: ['The fixture keeps amber grommets.'], inFileAfter: false });
}, 300000);

it('W-PHRASE-BOTH memory_forget called with note ids and a phrase together, or with a phrase under 3 characters, removes nothing, at the mount and at the route; the phrase alone then removes the note', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture phrase both', 'no-limits', 'memcoreflux');
  const saved = await fluxSave(bot, 'ochre thimbles', 'door-phrase-b1'), both = { noteIds: [saved?.result?.noteId ?? 'none'], phrase: 'ochre thimbles' };
  const tool = [answered((await phraseForget(bot, both)).requests), answered((await phraseForget(bot, { phrase: 'oc' })).requests)];
  const route = (await fluxTurn(bot, bot.threadId, `Door turn ${++turn}.`, [{ route: FORGET, body: { ...both, idempotencyKey: `${Date.now()}-door-pb-both` } }, { route: FORGET, body: { phrase: 'oc', idempotencyKey: `${Date.now()}-door-pb-short` } }]))[0]?.calls.map(call => [call.status, call.result?.notes]);
  const kept = await fluxFind(bot, 'ochre thimbles');
  const before = await shownOf(bot), alone = await forgetReply(bot, await phraseForget(bot, { phrase: 'ochre thimbles' }), before);
  expect({ unsettled, saved: saved?.status, tool, route, kept, alone, after: await fluxFind(bot, 'ochre thimbles') })
    .toEqual({ unsettled: 0, saved: 200, tool: [{ ok: false, result: 'Memory request rejected: give either noteIds or phrase, exactly one of them' }, { ok: false, result: 'Memory request rejected: phrase: phrase must be at least 3 characters and at most 256 UTF-8 bytes' }], route: [[400, undefined], [400, undefined]], kept: ['The fixture keeps ochre thimbles.'], alone: REPLIED, after: [] });
}, 300000);
}

// r19 (ASTRA :10856, OPUS :10855 HIGH 1, FABLE :10857 HIGH 1): A FORGET SENT TWICE. The memory mount sends a memory_forget call again when its
// answer was lost (server/drivers/memory-proxy.ts, a write is retried), and a phrase names whatever holds it when the forget runs. The answer
// is lost here for real: the started server runs the forget route to its end, and its reply is thrown away with the connection (LOSS_FIXTURE,
// armed by a file), so the spawned proxy of the owner's turn retries on its own. Leg `alone`: nothing happens in between; leg `between`: the
// owner saves a note holding the phrase in the bot's second chat before the retry gets through. The call is run once: the answer is the first
// run's, and the note saved in between stays.
const LOSS_FIXTURE = `
    { const lossHttp = await import('node:http'), lossFs = await import('node:fs'), lossPath = await import('node:path'), lossEmit = lossHttp.Server.prototype.emit;
      lossHttp.Server.prototype.emit = function (name, req, res) {
        const lossRoute = String(req?.url ?? '').split('?')[0];
        if (name === 'request' && (lossRoute === '/api/internal/memory/forget' || lossRoute === '/api/internal/memory/save')) {
          const arm = lossPath.join(process.env.MURAGE_DATA_DIR, lossRoute.endsWith('/save') ? 'memcore-save-lose' : 'memcore-forget-lose');
          lossFs.appendFileSync(arm + '.attempts', 'a');
          // r49 watched (ASTRA :14287): the route runs and answers as shipped. Written down: the status and code the route itself answered (the turn's
          // response fence, consuming-turn-response.ts, is handed it and may send the stop line instead), and what the caller was sent
          if (lossFs.existsSync(arm + '.watch')) { const watched = arm + '.watched', codeOf = chunk => { try { return String(JSON.parse(String(chunk ?? '')).error ?? '').split(':')[0] || null; } catch { return String(chunk ?? '').split('.')[0] || null; } };
            res.memcoreDoorWatch = (status, chunk) => lossFs.appendFileSync(watched, JSON.stringify(['door', status, codeOf(chunk)]) + String.fromCharCode(10));
            const watchEnd = res.end; res.end = function (chunk, ...rest) { lossFs.appendFileSync(watched, JSON.stringify(['sent', res.statusCode, codeOf(chunk)]) + String.fromCharCode(10)); return watchEnd.apply(this, [chunk, ...rest]); }; }
          // armed: the route runs as shipped, and what it would have answered never leaves (the caller sees a dropped connection); its status and error code are written down
          if (lossFs.existsSync(arm)) { let lossStatus = null; res.writeHead = status => { lossStatus = status; return res; }; res.write = () => true; res.end = chunk => { let lossCode = null; try { lossCode = String(JSON.parse(String(chunk ?? '')).error ?? '').split(':')[0] || null; } catch { /* no JSON body */ } lossFs.appendFileSync(arm + '.answers', JSON.stringify([lossStatus ?? res.statusCode, lossCode]) + String.fromCharCode(10)); lossFs.appendFileSync(arm + '.lost', 'x'); req.socket.destroy(); return res; }; }
        }
        return lossEmit.apply(this, arguments);
      }; }
`;
/** r49 (ASTRA :14287): the turn's response fence (consuming-turn-response.ts consumingHttpWriter) is handed the route's own answer and may send
 *  the stop line instead. Loaded before any server module (the Flux fixture's driver import loads the fence), it hands a request that LOSS_FIXTURE
 *  watches the status and body the route itself answered. Nothing else changes: the fence sends as shipped. */
const FENCE_WATCH_FIXTURE = `
    { const watchPath = await import('node:path');
      const watchModule = await import('node:module'), watchUrl = await import('node:url'), watchTarget = watchUrl.pathToFileURL(watchPath.join(process.cwd(), 'server', 'consuming-turn-response.ts')).href;
      const watchAnchor = '    end: (data?: string | Uint8Array | (() => void), encoding?: BufferEncoding | (() => void), callback?: () => void) => {' + String.fromCharCode(10);
      watchModule.registerHooks({load(url, context, next) { const loaded = next(url, context); if (url.split('?')[0] !== watchTarget) return loaded;
        const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
        if (source.split(watchAnchor).length !== 2) throw Error('response fence end anchor changed');
        return {...loaded, source: source.replace(watchAnchor, watchAnchor + '      (raw as any).memcoreDoorWatch?.(status, data);' + String.fromCharCode(10))}; }});
    }
`;
/** r48: what the door stored for a keyed forget (memcore forget_replay, kept in the transaction that removed the notes; its `at` is the key's issue
 *  time), checked independently of the answer the calling turn receives. */
const storedForget = (issued: number) => { const db = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'), { readOnly: true });
  try { return db.prepare('SELECT notes, entries, refused FROM forget_replay WHERE at=?').all(issued).map((row: any) => [Number(row.notes), Number(row.entries), Number(row.refused)]); } finally { db.close(); } };
/** r49 (ASTRA :14287): one owner line of the close-proving engine whose plan is the keyed step. `door`: the status and error code the forget route
 *  itself answered first (LOSS_FIXTURE watched, nothing dropped). `sent` is the response the calling turn receives. */
async function keyedLine(bot: Bot, step: { route: string; body: unknown }) {
  const watch = join(fixture.info.dataDir, 'memcore-forget-lose');
  rmSync(`${watch}.watched`, { force: true }); writeFileSync(`${watch}.watch`, '1');
  try { const calls = (await turnOf(bot, [step])).calls;
    const watched = existsSync(`${watch}.watched`) ? readFileSync(`${watch}.watched`, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    return { calls: calls.length, door: watched.find(row => row[0] === 'door')?.slice(1) ?? null, sent: watched.filter(row => row[0] === 'sent').map(row => row.slice(1)) };
  } finally { rmSync(`${watch}.watch`, { force: true }); }
}
// Re-send the same keyed body from the next owner turn. The proxy normally stamps a new key for each tool call, so the fixture uses
// the authenticated HTTP route with its active turn credential. Check both the reply and the stored notes.
if (group === 'Tools') {
it('W-PHRASE-RETRY a memory_forget by phrase sent again with its key is run once: the second arrival removes nothing, and a note holding the phrase saved before it stays', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture phrase retry', 'no-limits', 'memcoreseen');
  const listed = async () => ((await api('POST', '/api/memory/action', { action: 'notes-list', botId: bot.id })).body.notes ?? []).map((note: any) => [String(note.text), note.state]).sort();
  const saved = [(await run(bot, [save('The fixture keeps russet thimbles.', 'door-retry-t1')]))[0]?.status, (await run(bot, [save('The fixture keeps sorrel thimbles.', 'door-retry-t2')]))[0]?.status];
  const issued = Date.now(), step = { route: FORGET, body: { phrase: 'sorrel thimbles', idempotencyKey: `${issued}-door-retry-k1` } };
  const first = await keyedLine(bot, step), once = await listed(), stored = storedForget(issued);
  const between = (await run(bot, [save('The fixture keeps more sorrel thimbles.', 'door-retry-t3')]))[0]?.status;
  const again = await keyedLine(bot, step); // the same keyed body again, from the owner's next line in the same chat
  // r49 (ASTRA :14287): the file bytes too: the forgotten note's words are in no byte of the core file, the newer note's are
  const inFile = ['keeps sorrel thimbles', 'keeps more sorrel thimbles'].map(words => coreBytes().includes(words));
  expect({ unsettled, saved, first, once, stored, between, again, storedAfter: storedForget(issued), after: await listed(), inFile })
    .toEqual({ unsettled: 0, saved: [200, 200], first: { calls: 1, door: [200, null], sent: [[200, null]] }, once: [['The fixture keeps russet thimbles.', 'active']], stored: [[1, 1, 0]], between: 200,
      again: { calls: 1, door: [200, null], sent: [[200, null]] }, storedAfter: [[1, 1, 0]],
      after: [['The fixture keeps more sorrel thimbles.', 'active'], ['The fixture keeps russet thimbles.', 'active']], inFile: [false, true] });
}, 300000);
it('W-PHRASE-SETTINGS-RETRY a Settings forget by phrase sent again with its key is answered from the first run and leaves a note saved in between; a phrase with no key, or a used key with another request, removes nothing; a new key is a new forget', async () => {
  const bot = await make('Door fixture phrase settings retry', 'no-limits', 'memcoreflux'), other = await make('Door fixture phrase settings retry other', 'no-limits', 'memcoreflux');
  const act = (body: unknown) => api('POST', '/api/memory/action', body), request = { action: 'notes-forget', phrase: 'umber thimbles', idempotencyKey: `${Date.now()}-door-retry-s1` };
  const listed = async () => (await Promise.all([bot, other].map(async one => ((await act({ action: 'notes-list', botId: one.id })).body.notes ?? []).map((note: any) => String(note.text)).sort()))).flat();
  const told = (answer: Awaited<ReturnType<typeof act>>) => [answer.status, answer.body.notes, answer.body.stored, answer.body.done, answer.body.pending];
  const one = await fluxSave(bot, 'umber thimbles', 'door-retry-s1');
  // no key: refused whole, at the Settings action and at the bot's tool route
  const keyless = [(await act({ action: 'notes-forget', phrase: 'umber thimbles' })).status, ...(await fluxTurn(bot, bot.threadId, `Door turn ${++turn}.`, [{ route: FORGET, body: { phrase: 'umber thimbles' } }]))[0]?.calls.map(call => call.status) ?? []];
  const kept = await listed();
  const first = await act(request);
  const two = await fluxSave(other, 'a tin of umber thimbles', 'door-retry-s2');
  const again = await act(request);
  // the used key with other words (of the same length, then of another), or with ids: not a repeat, refused and nothing removed
  const reused = [(await act({ ...request, phrase: 'umber grommets' })).status, (await act({ ...request, phrase: 'tin of umber' })).status, (await act({ action: 'notes-forget', noteIds: [two?.result?.noteId ?? 'none'], idempotencyKey: request.idempotencyKey })).status];
  const left = await listed();
  const fresh = await act({ ...request, idempotencyKey: `${Date.now()}-door-retry-s3` });
  expect({ unsettled, saved: [one?.status, two?.status], keyless, kept, first: told(first), again: told(again), reused, left, fresh: told(fresh), after: await listed() })
    .toEqual({ unsettled: 0, saved: [200, 200], keyless: [400, 400], kept: ['The fixture keeps umber thimbles.'], first: [200, 1, true, false, ['engine-sessions', 'messages', 'legacy-copy']], again: [200, 1, true, false, ['engine-sessions', 'messages', 'legacy-copy']],
      reused: [409, 409, 409], left: ['The fixture keeps a tin of umber thimbles.'], fresh: [200, 1, true, false, ['engine-sessions', 'messages', 'legacy-copy']], after: [] });
}, 300000);
}

// r19, what is left of OPEN A (OPUS :10855 HIGH 2, FABLE :10857 HIGH 2): the owner-AUDIENCE half of the offer rule (server/index.ts
// memoryIntegration(..., directOwnerAudience && directHumanInput !== undefined)). A GUARD, NOT a real-path witness, and it says so: no HTTP
// request reaches a direct turn that has typed input and is not owner audience (an unproven send is started unattended, index.ts admitDirectSend;
// the owner's line in a channel person's chat is refused 403 before any mount is built; a chain a not-owner turn started carries commsDepth,
// a delegation or an automation source; see SITES.md r19). So the conjunct only stands behind those earlier fences. This row holds it there:
// the server's own startTurn is called (START_FIXTURE: the loaded server/index.ts gets a few lines that read a command file, nothing else is
// changed) with a line not proven to be the owner's and NOT marked unattended, in the bot's own chat. The mount it is handed is not marked.
const START_FIXTURE = `
    { const startFs = await import('node:fs'), startPath = await import('node:path'), startModule = await import('node:module'), startUrl = await import('node:url');
      const startTarget = startUrl.pathToFileURL(startPath.join(process.cwd(), 'server', 'index.ts')).href;
      const startDrive = String.fromCharCode(10) + ';setInterval(() => { void (async () => { const fs = await import("node:fs"), path = await import("node:path"), file = path.join(process.env.MURAGE_DATA_DIR ?? "", "memcore-door-start.json"); if (!fs.existsSync(file)) return; const command = JSON.parse(fs.readFileSync(file, "utf8")); fs.rmSync(file); try { await startTurn(command.botId, command.text, command.opts); } catch (error) { fs.writeFileSync(file + ".error", String(error?.message ?? error)); } })(); }, 50).unref();';
      startModule.registerHooks({load(url, context, next) { const loaded = next(url, context); if (url.split('?')[0] !== startTarget) return loaded;
        return {...loaded, source: (typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8')) + startDrive}; }}); }
`;
if (group === 'Tools') {
it("GUARD-TOOL-FORGET-AUDIENCE a line with typed input that is not proven to be the owner's (startTurn called directly, not unattended) is handed a memory mount not marked for memory_forget; the owner's typed line's mount is", async () => {
  const bot = await make('Door fixture forget audience', 'no-limits', 'memcoreseen'), start = join(fixture.info.dataDir, 'memcore-door-start.json');
  const typed = handed((await run(bot, MOUNT))[0]);
  const before = results().length;
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify(MOUNT)); rmSync(`${start}.error`, { force: true });
  writeWhole(start, JSON.stringify({ botId: bot.id, text: `Door turn ${++turn}.`, opts: { threadId: bot.threadId, origin: 'unproven' } }));
  await expect.poll(() => results().length > before || existsSync(`${start}.error`), { timeout: 60000 }).toBe(true);
  const unproven = handed(results()[before]?.calls[0]), failed = existsSync(`${start}.error`) ? readFileSync(`${start}.error`, 'utf8') : null;
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
  unsettled += await busy() ? 1 : 0;
  // the prompt of that turn carries the line as typed input would be carried, and no saved-notes heading (the render asks the same two facts)
  expect({ unsettled, failed, typed, unproven, again: handed((await run(bot, MOUNT))[0]) })
    .toEqual({ unsettled: 0, failed: null, typed: [true, '1', '1'], unproven: [true, '1', null], again: [true, '1', '1'] });
}, 300000);

// r20 (ASTRA on f4a87313af, HIGH at memcore/index.ts:232): A FORGET SENT AGAIN AFTER ITS KEPT ANSWER WAS DROPPED. Kept answers are bounded (the newest 4,096, one day), and a repeat whose answer had been dropped ran as a new forget: a note holding the phrase saved since the first run was removed. Now a forget's key carries the time it was made, the newest issue time ever dropped is kept, and a key made no later than it is refused whole. The two W- rows drop the first answer by count through the real Settings action after seeding the preceding no-op answers. One row per door (SITES.md r20).
// The GUARD row drops it by AGE (Astra pre-check of this round): a key made over a day ago is dropped by the very next keyed forget, the table is then nearly empty, and only the first check stands between the repeat and a second run. It holds the mark at the dropped key's own issue time (`at or before`). It must run before the two W- rows (they leave a newer mark).
it('GUARD-FORGET-LATE-AGED a Settings forget whose key was made over a day ago is dropped by the next keyed forget; sent again it is refused and the note saved since stays', async () => { const bot = await make('Door fixture late aged', 'no-limits', 'memcoreflux'), act = (body: unknown) => api('POST', '/api/memory/action', body), request = { action: 'notes-forget', phrase: 'ecru thimbles', idempotencyKey: `${Date.now() - 90000000}-door-aged-s1` }; const one = await fluxSave(bot, 'ecru thimbles', 'door-aged-s1'), first = await act(request), two = await fluxSave(bot, 'a box of ecru thimbles', 'door-aged-s2'), next = await act({ action: 'notes-forget', phrase: 'no such thimbles', idempotencyKey: `${Date.now()}-door-aged-s3` }), late = await act(request);
  expect({ unsettled, saved: [one?.status, two?.status], first: [first.status, first.body.notes ?? null], next: [next.status, next.body.notes ?? null], late: [late.status, late.body.notes ?? null, String(late.body.error ?? '').split(':')[0]], left: ((await act({ action: 'notes-list', botId: bot.id })).body.notes ?? []).map((note: any) => String(note.text)) }).toEqual({ unsettled: 0, saved: [200, 200], first: [200, 1], next: [200, 0], late: [409, null, 'MEMORY_FORGET_TOO_LATE'], left: ['The fixture keeps a box of ecru thimbles.'] });
}, 300000);
const LATE_FILL = 4096;
async function lateFill(tag: string, issued: number): Promise<number> {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'));
  try {
    db.exec('PRAGMA busy_timeout=10000');
    expect(db.prepare('SELECT count(*) AS n FROM forget_replay WHERE at>=?').get(issued)?.n).toBe(1);
    // The target is the next-oldest answer. The next real forget must drop it and advance the cut.
    db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO forget_replay(key,shape,notes,entries,refused,stored,at)
      SELECT 'fixture-replay-'||?||'-'||i,'fixture-no-op',0,0,0,1,? FROM n`).run(LATE_FILL - 1, tag, issued + 1);
  } finally { db.close(); }
  const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [`late-${tag}`], idempotencyKey: `${Math.max(Date.now(), issued + 2)}-door-late-fill-${tag}` });
  expect(storedForget(issued)).toEqual([]);
  return Number(answer.status !== 200);
}
it('W-FORGET-LATE-SETTINGS a Settings forget by phrase sent again after its kept answer was dropped is refused and removes nothing: the note saved since the first run stays; a new key is a new forget', async () => {
  const bot = await make('Door fixture late settings', 'no-limits', 'memcoreflux'), other = await make('Door fixture late settings other', 'no-limits', 'memcoreflux');
  const issued = Date.now(), act = (body: unknown) => api('POST', '/api/memory/action', body), request = { action: 'notes-forget', phrase: 'taupe thimbles', idempotencyKey: `${issued}-door-late-s1` };
  const listed = async () => (await Promise.all([bot, other].map(async one => ((await act({ action: 'notes-list', botId: one.id })).body.notes ?? []).map((note: any) => String(note.text)).sort()))).flat();
  const told = (answer: Awaited<ReturnType<typeof act>>) => [answer.status, answer.body.notes ?? null, answer.body.stored ?? null];
  const one = await fluxSave(bot, 'taupe thimbles', 'door-late-s1');
  const first = await act(request), filled = await lateFill('s', issued);
  const two = await fluxSave(other, 'a crate of taupe thimbles', 'door-late-s2');
  const late = await act(request), left = await listed();
  const fresh = await act({ ...request, idempotencyKey: `${Date.now()}-door-late-s3` }), after = await listed();
  // a key that does not say when it was made cannot be placed before or after a dropped answer: refused whole (asked last, with words no note holds)
  const timeless = (await Promise.all(['door-late-s4', `${Date.now() + 3600000}-door-late-s5`].map(idempotencyKey => act({ action: 'notes-forget', phrase: 'no such thimbles', idempotencyKey })))).map(answer => [answer.status, String(answer.body.error ?? '').split(':')[0]]); // nor may a key say it was made an hour from now
  expect({ unsettled, saved: [one?.status, two?.status], first: told(first), filled, late: [...told(late), String(late.body.error ?? '').split(':')[0]], left, fresh: told(fresh), after, timeless })
    .toEqual({ unsettled: 0, saved: [200, 200], first: [200, 1, true], filled: 0, late: [409, null, null, 'MEMORY_FORGET_TOO_LATE'], left: ['The fixture keeps a crate of taupe thimbles.'], fresh: [200, 1, true], after: [], timeless: [[400, 'INVALID_MEMORY_ARGUMENTS'], [400, 'INVALID_MEMORY_ARGUMENTS']] });
}, 300000);

// r48 (FABLE :14234 HIGH 3, ASTRA :14233 :1605; DESIGN-FORGETFLUX-1026 section 6): the same keyed body sent again from the owner's next line after
// its kept answer was dropped is refused (MEMORY_FORGET_TOO_LATE), not run again; sent as in W-PHRASE-RETRY. Read from the notes: the note saved
// since the first run stays. A guard (green on base too).
it('W-FORGET-LATE-TOOL a memory_forget by phrase sent again with its key after its kept answer was dropped is refused, not run again: the note saved since the first run stays', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture late tool', 'no-limits', 'memcoreseen');
  const listed = async () => ((await api('POST', '/api/memory/action', { action: 'notes-list', botId: bot.id })).body.notes ?? []).map((note: any) => [String(note.text), note.state]).sort();
  const saved = (await run(bot, [save('The fixture keeps fawn thimbles.', 'door-late-t1')]))[0]?.status;
  const issued = Date.now(), step = { route: FORGET, body: { phrase: 'fawn thimbles', idempotencyKey: `${issued}-door-late-k1` } };
  const first = await keyedLine(bot, step), once = await listed(), stored = storedForget(issued);
  // the owner saves a note holding the phrase, and then more keyed forgets arrive than answers are kept
  const between = (await run(bot, [save('The fixture keeps more fawn thimbles.', 'door-late-t2')]))[0]?.status;
  const filled = await lateFill('t', issued), dropped = storedForget(issued);
  const again = await keyedLine(bot, step); // the same keyed body again, from the owner's next line in the same chat
  const inFile = ['keeps fawn thimbles', 'keeps more fawn thimbles'].map(words => coreBytes().includes(words)); // r49 (ASTRA :14287)
  expect({ unsettled, saved, first, once, stored, between, filled, dropped, again, storedAfter: storedForget(issued), after: await listed(), inFile })
    .toEqual({ unsettled: 0, saved: 200, first: { calls: 1, door: [200, null], sent: [[200, null]] }, once: [], stored: [[1, 1, 0]], between: 200, filled: 0, dropped: [],
      again: { calls: 1, door: [409, 'MEMORY_FORGET_TOO_LATE'], sent: [[409, 'MEMORY_FORGET_TOO_LATE']] }, storedAfter: [], after: [['The fixture keeps more fawn thimbles.', 'active']], inFile: [false, true] });
}, 300000);
// r22 (OPUS :10918 H2, FABLE :10919 HIGH 2, SITES.md V4; DECISIONS D34): A SAVE SENT AGAIN AFTER ITS NOTE WAS FORGOTTEN. The only kept record of a save was its note row, and a forget removes that row, so the mount's retry of a memory_save whose answer was lost wrote the forgotten note back. The answer is lost for real (LOSS_FIXTURE on the save route: the route runs to its end and its reply is thrown away with the connection), the spawned proxy of the owner's turn retries on its own, and the owner forgets the note in Settings in between. Leg `alone` is the control: with no forget in between the retry is answered with the note the first run wrote, once.
it('W-SAVE-RETRY-FORGOTTEN a memory_save whose answer was lost and whose note the owner then forgot is refused when the mount sends it again: the note stays gone, no byte of the file holds it, and a new save call saves', async () => {
  const bot = await make('Door fixture save retry', 'no-limits', 'memcoreflux'), file = (name: string) => join(fixture.info.dataDir, name), arm = file('memcore-save-lose');
  const size = (name: string) => existsSync(name) ? readFileSync(name, 'utf8').length : 0, busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  const act = (body: unknown) => api('POST', '/api/memory/action', body), listed = async () => ((await act({ action: 'notes-list', botId: bot.id })).body.notes ?? []) as Array<{ noteId: string; text: string }>;
  /** One owner line whose model asks for the save; every answer of the save route is lost until `between` has run and one more attempt has been lost after it. */
  const lostThenRetried = async (words: string, key: string, between: () => Promise<unknown>) => {
    for (const name of [arm, `${arm}.lost`, `${arm}.attempts`, `${arm}.answers`]) rmSync(name, { force: true });
    writeFileSync(arm, '1'); writeFileSync(file('memcore-door-plan.json'), JSON.stringify(askTool('memory_save', { text: `The fixture keeps ${words}.`, evidence: [{ quote: `the fixture keeps ${words}` }], idempotencyKey: key })));
    const before = fluxSent().length, sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Please remember that the fixture keeps ${words}.` })).status;
    await expect.poll(() => size(`${arm}.lost`), { timeout: 60000 }).toBeGreaterThan(0); // the first run is over and its answer is gone
    const written = (await listed()).map(note => note.text), done = await between(), lost = size(`${arm}.lost`);
    await expect.poll(() => size(`${arm}.lost`), { timeout: 60000 }).toBeGreaterThan(lost); // one more attempt of the same call has run since
    rmSync(arm);
    await expect.poll(busy, { timeout: 90000 }).toBe(false);
    const answer = JSON.stringify(answered(fluxSent().slice(before) as FluxRequest[]) ?? null);
    const lostAnswers = readFileSync(`${arm}.answers`, 'utf8').split('\n').filter(Boolean);
    // what the save route answered and nobody received: the first run, then every attempt made after `between` (each one once)
    return { sent, written, between: done, first: lostAnswers[0], late: [...new Set(lostAnswers.slice(lost))], saved: /"saved":\s*true/.test(answer) };
  };
  const alone = await lostThenRetried('sienna thimbles', 'door-save-retry-1', async () => null), kept = (await listed()).map(note => note.text);
  const forgotten = await lostThenRetried('sepia thimbles', 'door-save-retry-2', async () => { const answer = await act({ action: 'notes-forget', noteIds: (await listed()).filter(note => note.text.includes('sepia')).map(note => note.noteId) }); return [answer.status, answer.body.notes ?? null, answer.body.stored ?? null]; });
  // `saved: false` in that leg: the owner's forget ends the turn that still held the note's words (the session fence of r8 to r11), so the model is handed no answer of the tool; what the door answered each attempt is read from the lost answers
  const left = (await listed()).map(note => note.text), bytes = coreBytes().includes('sepia thimbles');
  // the same words under the same key in a NEW call (a new owner line): a new save, taken
  const fresh = await toolTurn(bot, askTool('memory_save', { text: 'The fixture keeps sepia thimbles.', evidence: [{ quote: 'the fixture keeps sepia thimbles' }], idempotencyKey: 'door-save-retry-2' }), async () => (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Please remember that the fixture keeps sepia thimbles.' })).status);
  expect({ unsettled, alone, kept, forgotten, left, bytes, fresh: /"saved":\s*true/.test(JSON.stringify(answered(fresh.requests) ?? null)), after: (await listed()).map(note => note.text).sort() })
    .toEqual({ unsettled: 0, alone: { sent: 202, written: ['The fixture keeps sienna thimbles.'], between: null, first: '[200,null]', late: ['[200,null]'], saved: true }, kept: ['The fixture keeps sienna thimbles.'],
      forgotten: { sent: 202, written: ['The fixture keeps sepia thimbles.', 'The fixture keeps sienna thimbles.'], between: [200, 1, true], first: '[200,null]', late: ['[409,"MEMORY_SAVE_TOO_LATE"]'], saved: false }, left: ['The fixture keeps sienna thimbles.'], bytes: false, fresh: true,
      after: ['The fixture keeps sepia thimbles.', 'The fixture keeps sienna thimbles.'] });
}, 300000);

// The save door takes no save that does not say when its call was made, nor one that says it was made over five minutes from now (were that note forgotten, the mark would stand ahead of every honest save). A GUARD: the engine posts to the save route with the turn's own credential, the way a mount would, without the shipped proxy.
it('GUARD-SAVE-CALLED a save with no call time, or one made an hour from now, is refused whole and saves nothing; the same save with its call time is taken', async () => {
  const bot = await make('Door fixture save called');
  const [timeless, ahead, taken, found] = await run(bot, [{ route: SAVE, body: { text: 'The fixture keeps buff thimbles.', idempotencyKey: 'door-called-1' } }, { route: SAVE, body: { text: 'The fixture keeps buff thimbles.', calledAt: Date.now() + 3600000, idempotencyKey: 'door-called-2' } }, save('The fixture keeps buff thimbles.', 'door-called-3'), find('buff thimbles')]);
  expect({ unsettled, timeless: timeless?.status, ahead: ahead?.status, taken: [taken?.status, taken?.result?.saved], texts: texts(found) }).toEqual({ unsettled: 0, timeless: 400, ahead: 400, taken: [200, true], texts: ['The fixture keeps buff thimbles.'] });
}, 240000);

// The bounds of that mark (Opus self-review of r22): it is written when the note goes by its RECORD too (the tool door's recordIds), it is the forgotten note's own call time (a save called one millisecond later is taken, however long before the forget that was), and it is kept per bot (another bot's older call is taken). A GUARD: the engine posts to the routes with the turn's own credential and chooses the call times itself.
it("GUARD-SAVE-CUT a note forgotten by its record leaves the mark at its own call time: a save called at that time is refused, one called a millisecond later is taken, and another bot's earlier call is taken", async () => {
  const bot = await make('Door fixture save cut', 'no-limits', 'memcoreseen'), other = await make('Door fixture save cut other'), at = called() + 5;
  const stamped = (text: string, calledAt: number, idempotencyKey: string) => ({ route: SAVE, body: { text, calledAt, idempotencyKey } });
  const [first, found] = await run(bot, [stamped('The fixture keeps dun thimbles.', at, 'door-cut-1'), find('dun thimbles')]);
  const [forgot] = await run(bot, [{ route: FORGET, body: { recordIds: (found?.result?.hits ?? []).map((hit: any) => hit.id) } }]);
  const [same, later, left] = await run(bot, [stamped('The fixture keeps dun thimbles.', at, 'door-cut-2'), stamped('The fixture keeps fallow thimbles.', at + 1, 'door-cut-3'), find('thimbles')]);
  const [apart] = await run(other, [stamped('The fixture keeps bisque thimbles.', at - 1000, 'door-cut-4')]);
  expect({ unsettled, first: [first?.status, first?.result?.saved], forgot: [forgot?.status, forgot?.result?.notes], same: [same?.status, String(same?.result?.error ?? '').split(':')[0]], later: [later?.status, later?.result?.saved], left: texts(left), apart: [apart?.status, apart?.result?.saved] })
    .toEqual({ unsettled: 0, first: [200, true], forgot: [200, 1], same: [409, 'MEMORY_SAVE_TOO_LATE'], later: [200, true], left: ['The fixture keeps fallow thimbles.'], apart: [200, true] });
}, 240000);

// An index file made before the call-time column (Fable :11045 Medium 4, Opus :11044 Medium). The server of this file was started on such a file (beforeAll plants it). A GUARD, named so: the
// base of the save mark (f18bb70643) refuses calledAt by schema, so there is no behavioural base run; the fix-removed run is mutant OLD-NO-ALTER. The old note has no call time, so its forget raises no mark.
function coreRead(sql: string): unknown {
  try { const db = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db')); try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(sql).get()?.v ?? null; } finally { db.close(); } } catch (error) { return `ERROR ${String((error as Error)?.message ?? error)}`; }
}
it("GUARD-OLD-FILE on a core file made before the call-time column: a save is taken and its row keeps the call time, the old note is forgotten from Settings and leaves no mark, and an earlier-called save of a bot is still taken", async () => {
  const bot = await make('Door fixture old file'), at = called() + 5, act = (body: unknown) => api('POST', '/api/memory/action', body);
  const stamped = (text: string, calledAt: number, idempotencyKey: string) => ({ route: SAVE, body: { text, calledAt, idempotencyKey } });
  const old = [coreRead("SELECT seq AS v FROM notes WHERE id='n_0ldf11e00001'"), coreRead("SELECT called AS v FROM notes WHERE id='n_0ldf11e00001'")];
  const [first] = await run(bot, [stamped('The fixture keeps celadon thimbles.', at, 'door-old-1')]);
  const kept = coreRead("SELECT called AS v FROM notes WHERE text='The fixture keeps celadon thimbles.'");
  const forgot = await act({ action: 'notes-forget', noteIds: ['n_0ldf11e00001'], idempotencyKey: `${Date.now()}-door-old-s1` });
  const marks = coreRead("SELECT count(*) AS v FROM save_cut WHERE bot='door-old-bot'"), gone = coreRead("SELECT count(*) AS v FROM notes WHERE id='n_0ldf11e00001'");
  const [earlier, left] = await run(bot, [stamped('The fixture keeps puce thimbles.', at - 1000, 'door-old-2'), find('thimbles')]);
  expect({ unsettled, old, first: [first?.status, first?.result?.saved], kept: kept === at, forgot: [forgot.status, forgot.body.notes ?? null], marks, gone, earlier: [earlier?.status, earlier?.result?.saved], left: texts(left).sort() })
    .toEqual({ unsettled: 0, old: [1, null], first: [200, true], kept: true, forgot: [200, 1], marks: 0, gone: 0, earlier: [200, true], left: ['The fixture keeps celadon thimbles.', 'The fixture keeps puce thimbles.'] });
}, 240000);
}

// q1025-memraw-forget (DESIGN-MEMRAW-1025 section 6, decisions D1 and D2 as MAIN ruled them 2026-11-30T10:29Z; owners: these rows,
// message-db.ts forgetPhraseInMessages, Store.forgetPhraseInChats, the door's chat port and the mode door of the thread tools =
// q1025-memraw-forget). D2: forgetting a phrase writes "[forgotten]" into the chat the owner sees. D1: paused means nothing is captured, and
// the thread tools answer paused or off with no content. Each row reads the chat through the owner's own GET /api/bots and the rows of
// messages.db, and enters through the shipped routes (POST /api/memory/action, the memory mount's forget, the turn's thread-search route).
/** Messages of the installation's chat file whose text or stored JSON hold `words` (the rows the owner's chats are read from). */
function chatRowsHolding(words: string): number {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return Number((db.prepare('SELECT count(*) AS n FROM messages WHERE instr(text,?)>0 OR instr(json,?)>0').get(words, words) as { n: number }).n); } finally { db.close(); }
}
/** Captured memory sources whose stored words hold `words` (the old layer's capture, server/memory/capture.ts). */
function capturedHolding(words: string): number {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return Number((db.prepare('SELECT count(*) AS n FROM memory_source_versions WHERE instr(payload,?)>0').get(words) as { n: number }).n); } finally { db.close(); }
}
const chatTexts = async (bot: Bot) => (await rowsOf(bot)).map(row => String(row.text ?? ''));
const setMode = async (to: string) => (await api('POST', '/api/memory/action', { action: 'configure', mode: to })).status;

if (group === 'Threads') {
// Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9 (MAIN-RULING :34511/:34571, Sean's locked sentence "Your chats are
// not changed: delete a chat to remove its messages"): the owner's chat stays byte-identical, and the words reach no later engine input.
it('W4-CHAT-SETTINGS the Settings forget of a phrase leaves every chat the owner sees byte-identical, ends the kept engine sessions that held it, and the next turn of each bot is handed none of the words', async () => {
  const bot = await make('Door fixture chat forget', 'no-limits', 'memcorekept'), other = await make('Door fixture chat forget other', 'no-limits', 'memcorekept');
  await run(bot, [], undefined, `Door turn ${++turn}. My locker code is vermilion-4417.`);
  await run(other, [], undefined, `Door turn ${++turn}. The spare key opens vermilion-4417 too.`);
  const held = await keptTurn(bot), otherHeld = await keptTurn(other);
  const rowsBefore = chatRowsHolding('vermilion-4417'), seenBefore = [...await chatTexts(bot), ...await chatTexts(other)];
  const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'vermilion-4417', idempotencyKey: `${Date.now()}-door-chat-forget` });
  const seen = [...await chatTexts(bot), ...await chatTexts(other)];
  const after = await keptTurn(bot), otherAfter = await keptTurn(other);
  expect({ unsettled, rowsBefore, forgot: [forgot.status, forgot.body.messages, forgot.body.pending, JSON.stringify(forgot.body).includes('vermilion')],
    unchanged: seen.join('\n') === seenBefore.join('\n'), holds: seen.filter(text => text.includes('vermilion-4417')).length, rowsAfter: chatRowsHolding('vermilion-4417'),
    held: [held.resumed, otherHeld.resumed], after: [after.resumed, otherAfter.resumed], handed: [after.has('vermilion-4417'), otherAfter.has('vermilion-4417')] })
    .toEqual({ unsettled: 0, rowsBefore: 2, forgot: [200, 2, ['engine-sessions', 'messages', 'legacy-copy'], false],
      unchanged: true, holds: 2, rowsAfter: 2, held: [true, true], after: [false, false], handed: [false, false] });
}, 300000);

// Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9 (MAIN-RULING :34511/:34571): the owner's chat stays byte-identical, and the
// forgetting bot's next engine request carries none of the phrase while the other bot, out of the tool's reach, is still handed its own line.
it("W4-CHAT-TOOL memory_forget of a phrase in the owner's turn keeps that turn, leaves that bot's chat byte-identical and hands its next engine request none of the phrase; another bot's chat is not in its reach and its next request still carries it", async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture chat tool', 'no-limits', 'memcoreflux'), other = await make('Door fixture chat tool other', 'no-limits', 'memcoreflux'); try { // r23: the row's bots go after it (the workspace holds 100)
  // r23 (Astra :12492): the owner's line holds the phrase in capitals, so only the one matcher (forget-match.ts) turns it on the tool path
  await fluxTurn(bot, bot.threadId, `Door turn ${++turn}. The gate code is CERISE-8812.`);
  await fluxTurn(other, other.threadId, `Door turn ${++turn}. Another gate is cerise-8812 as well.`);
  const mineBefore = await chatTexts(bot), before = await shownOf(bot), forgot = await phraseForget(bot, { phrase: 'cerise-8812' }), ended = await forgetReply(bot, forgot, before);
  const mine = await chatTexts(bot), theirs = await chatTexts(other);
  expect(forgot.requests.slice(1).some(request => /cerise-8812/i.test(request.sent))).toBe(false);
  const next = await fluxTurn(bot, bot.threadId, `Door turn ${++turn}.`), otherNext = await fluxTurn(other, other.threadId, `Door turn ${++turn}.`);
  expect({ unsettled, sent: forgot.sent, ended,
    mine: [mineBefore.every(text => mine.includes(text)), mine.some(text => text.includes('The gate code is CERISE-8812.')), mine.some(text => text.includes('[forgotten]'))],
    theirs: theirs.some(text => text.includes('Another gate is cerise-8812 as well.')),
    handed: [next.length > 0 && next.some(entry => /cerise-8812/i.test(entry.sent)), otherNext.some(entry => entry.sent.includes('Another gate is cerise-8812 as well.'))] })
    .toEqual({ unsettled: 0, sent: 202, ended: REPLIED, mine: [true, true, false], theirs: true, handed: [false, true] });
} finally { for (const made of [bot, other]) await api('DELETE', `/api/bots/${made.id}`); } }, 300000);

it('W7-THREAD-PAUSED with memory paused, capture only or off, thread_search on the turn route answers MEMORY_NOT_ACTIVE with no content; with memory on it finds the line', async () => {
  const bot = await make('Door fixture thread paused');
  await run(bot, [], undefined, `Door turn ${++turn}. The fixture keeps saffron trellises.`);
  const ask = { route: '/api/internal/memory/thread-search', body: { query: 'saffron trellises' } };
  const answers: Array<[number, unknown, boolean]> = [], status: number[] = [];
  try {
    for (const mode of ['paused', 'capture', 'off']) { status.push(await setMode(mode)); const [call] = await run(bot, [ask]); answers.push([call?.status ?? 0, call?.result?.error, JSON.stringify(call?.result ?? null).includes('saffron')]); }
  } finally { status.push(await setMode('active')); }
  const [on] = await run(bot, [ask]);
  expect({ unsettled, status, answers, on: [on?.status, JSON.stringify(on?.result ?? null).includes('saffron trellises')] })
    .toEqual({ unsettled: 0, status: [200, 200, 200, 200], answers: Array(3).fill([409, 'MEMORY_NOT_ACTIVE', false]), on: [200, true] });
}, 300000);

it('W7-CAPTURE-PAUSED a line said while memory is paused is not captured, then or after memory is on again; a line said with memory on is', async () => {
  const bot = await make('Door fixture capture paused');
  const status: number[] = [];
  try { status.push(await setMode('paused')); await run(bot, [], undefined, `Door turn ${++turn}. The fixture keeps ochre lanterns.`); } finally { status.push(await setMode('active')); }
  await run(bot, [], undefined, `Door turn ${++turn}. The fixture keeps ochre kettles.`);
  await expect.poll(() => capturedHolding('ochre kettles'), { timeout: 30000 }).toBeGreaterThan(0);
  expect({ unsettled, status, paused: capturedHolding('ochre lanterns'), inChat: (await chatTexts(bot)).some(text => text.includes('ochre lanterns')) })
    .toEqual({ unsettled: 0, status: [200, 200], paused: 0, inChat: true });
}, 300000);
}

/** Messages of the chat file holding `words` that are their turn's final answer (the reply's final patch, store.ts markTerminalAssistantMessage). */
function terminalHolding(words: string): number {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return Number((db.prepare("SELECT count(*) AS n FROM messages WHERE instr(text,?)>0 AND json_valid(json) AND json_extract(json,'$.turnTerminal')").get(words) as { n: number }).n); } finally { db.close(); }
}
if (group === 'Threads') {
it('W7B-PATCH-RESUMED a reply written while memory is paused whose final patch lands after memory is on again is not captured; a reply said with memory on is', async () => {
  const bot = await make('Door fixture patch resumed');
  const gate = `door-hold-${Date.now()}`, words = 'umber weathervanes', status: number[] = [];
  let open = -1;
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ say: `The fixture keeps ${words}.` }, { hold: gate }]));
  try {
    status.push(await setMode('paused'));
    status.push((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status);
    // the reply is in the chat, written while paused, and its turn is still open (not its final answer yet)
    await expect.poll(() => chatRowsHolding(words), { timeout: 60000 }).toBeGreaterThan(0);
    open = terminalHolding(words);
  } finally { status.push(await setMode('active')); writeFileSync(join(fixture.info.dataDir, gate), ''); }
  await expect.poll(() => terminalHolding(words), { timeout: 60000 }).toBe(1);
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
  unsettled += await busy() ? 1 : 0;
  // control: the same reply path with memory on is captured, so 0 above is the flag, not a capture that never runs
  await run(bot, [{ say: 'The fixture keeps umber kettles.' }] as never, undefined);
  await expect.poll(() => capturedHolding('umber kettles'), { timeout: 30000 }).toBeGreaterThan(0);
  expect({ unsettled, status, open, final: terminalHolding(words), paused: capturedHolding(words) })
    .toEqual({ unsettled: 0, status: [200, 202, 200], open: 0, final: 1, paused: 0 });
}, 300000);

it('W7B-PIECES a turn whose first reply piece is written while memory is paused and whose last piece comes after memory is on again captures only the later piece', async () => {
  const bot = await make('Door fixture pieces resumed');
  const gate = `door-hold-${Date.now()}`, words = 'sepia barometers', later = 'sepia kettles', status: number[] = [];
  let open = -1;
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ say: `The fixture keeps ${words}.` }, { hold: gate }, { then: `The fixture keeps ${later}.` }]));
  try {
    status.push(await setMode('paused'));
    status.push((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status);
    await expect.poll(() => chatRowsHolding(words), { timeout: 60000 }).toBeGreaterThan(0);
    open = terminalHolding(words);
  } finally { status.push(await setMode('active')); writeFileSync(join(fixture.info.dataDir, gate), ''); }
  // the later piece is its own row, the turn's final answer, and with memory on it is captured: the capture of this turn ran
  await expect.poll(() => capturedHolding(later), { timeout: 60000 }).toBeGreaterThan(0);
  expect({ status, open, rows: [chatRowsHolding(words), terminalHolding(later)], paused: capturedHolding(words) })
    .toEqual({ status: [200, 202, 200], open: 0, rows: [1, 1], paused: 0 });
}, 300000);

it('GUARD-FORGET-STRUCTURE a Settings forget of a phrase that is only a field name (parentId), a piece of a line id, or digits of a stored time changes no line: every chat reads as before', async () => {
  const bot = await make('Door fixture forget structure');
  await run(bot, [], undefined, `Door turn ${++turn}. The fixture keeps teal grommets.`);
  const before = await rowsOf(bot) as Array<{ id: string; at?: number }>;
  // the longest unbroken piece of the first line's id (stored as that line's id and as the next line's parentId), and six digits of its time
  const idPiece = String(before[0]?.id ?? '').split(/[^A-Za-z0-9]/).sort((one, two) => two.length - one.length)[0] ?? '';
  const phrases = ['parentId', idPiece, String(before[0]?.at ?? '').slice(3, 9)];
  const forgot: unknown[] = [];
  for (const [step, phrase] of phrases.entries()) { const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase, idempotencyKey: `${Date.now()}-door-structure-${step}` }); forgot.push([answer.status, answer.body.messages]); }
  expect({ before: [before.length > 1, phrases.every(phrase => phrase.length >= 6)], forgot, after: await rowsOf(bot) })
    .toEqual({ before: [true, true], forgot: Array(3).fill([200, 0]), after: before });
}, 240000);

// Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9, ADDENDUM 3 item 1 (MAIN-RULING :34511/:34571): a Forget no longer
// rewrites the chat, so every row (said words, picture, type, tag, engine, provenance) stays byte-identical; the two lines that say a matched
// phrase leave the next engine input whole, the line that says none is still handed.
it('GUARD-FORGET-REFERENCES a Settings forget of a phrase that is also in a picture\'s file name, its type, or the attached-image tag of a line leaves every row byte-identical (the picture, its type and the tag still name the same file) and takes only the lines that say it out of the next engine input', async () => {
  const bot = await make('Door fixture forget references');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  await run(bot, [{ image: png }, { say: 'I drew the chart as image/png, saved as chart.png.' }] as never, undefined, `Door turn ${++turn}. Draw the chart.`);
  const drawn = (await rowsOf(bot) as Array<{ id: string; text?: string; attachments?: Array<{ path: string; mime: string }> }>).find(row => row.attachments?.length);
  const path = drawn?.attachments?.[0]?.path ?? '';
  // the owner's next line names the picture with the composer's tag (src/lib/composer-attachments.ts), and says the file name too
  // Opus r5: its reply says none of the phrases; late-1 and provider sit only in its engine and provenance fields, so it is still handed
  await run(bot, [say('The fixture filed it away.')], undefined, `Door turn ${++turn}. Keep chart.png safe.\n<attached-image path="${path}" />`);
  const pre = await keptTurn(bot), before = await rowsOf(bot) as Array<{ id: string; text?: string; attachments?: unknown }>;
  const stored = storedOf(bot.threadId);
  const forgot: unknown[] = [];
  // late-1 is the model the reply ran on (the row's engine label at its root) and provider is the reply's provenance, a root control field
  // (as handoffFrom is): neither is said words (message-db.ts forgetInSaid rewrites only a text row's text and owner view), so neither is rewritten
  for (const [step, phrase] of ['image/png', '.png', 'late-1', 'provider'].entries()) { const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase, idempotencyKey: `${Date.now()}-door-references-${step}` }); forgot.push(answer.status); }
  expect(storedOf(bot.threadId)).toEqual(stored);
  const after = await rowsOf(bot) as Array<{ id: string; text?: string; attachments?: unknown }>, post = await keptTurn(bot);
  const ownerRows = before.map(row => row.text === 'I drew the chart as image/png, saved as chart.png.' ? { ...row, withheldFromBots: 'forgotten' } : row);
  const byId = (rows: typeof after, id: string | undefined) => rows.find(row => row.id === id);
  const tagged = after.find(row => String(row.text ?? '').includes('<attached-image'));
  const handed = (turn: { has: (words: string) => boolean }) => ['I drew the chart as image/png', 'Keep chart.png safe', 'Draw the chart.', 'The fixture filed it away.'].map(words => turn.has(words));
  const filed = after.find(row => row.text === 'The fixture filed it away.') as any;
  expect({ unsettled, named: [path.endsWith('.png'), drawn?.attachments?.[0]?.mime], forgot, said: after.filter(row => String(row.text ?? '').startsWith('I drew the chart')).map(row => row.text), attachments: byId(after, drawn?.id)?.attachments,
    tagged: tagged?.text?.replace(/^Door turn \d+\. /, ''), engine: (byId(after, drawn?.id) as any)?.engine?.model, provenance: (byId(after, drawn?.id) as any)?.provenance, filed: [filed?.engine?.model, filed?.provenance], rows: after, handed: [handed(pre), handed(post)] })
    .toEqual({ unsettled: 0, named: [true, 'image/png'], forgot: [200, 200, 200, 200], said: ['I drew the chart as image/png, saved as chart.png.'], attachments: byId(before, drawn?.id)?.attachments,
      tagged: `Keep chart.png safe.\n<attached-image path="${path}" />`, engine: 'late-1', provenance: 'provider', filed: ['late-1', 'provider'], rows: ownerRows, handed: [[true, true, true, true], [false, false, true, true]] });
}, 240000);

/** The stored JSON of every row of a chat, in storage order (messages.db, as the owner's chat is read from it). */
function storedOf(threadId: string): Array<Record<string, any>> {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return (db.prepare('SELECT json FROM messages WHERE thread_id=? ORDER BY rowid').all(threadId) as Array<{ json: string }>).map(row => JSON.parse(String(row.json))); } finally { db.close(); }
}
// SITES.md (r5): one row per stored place a phrase can sit in, driven through the shipped routes. Said words (the owner's line, the bot's
// reply and the owner's own view of it) are kept as said: _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9 (MAIN-RULING
// :34511/:34571). A queued routine confirmation card that holds the phrase loses it and its Allow is held (409, the owner asks again):
// MAIN-RULING :33963 REWRITE + HOLD, re-pinned per :34205/:34213.
it("GUARD-FORGET-SAID-ONLY a Settings forget keeps the owner's line, the bot's reply and the owner's own view of that reply as said; a routine confirmation card that holds the phrase loses it and its Allow is held (REWRITE + HOLD, :33963)", async () => {
  const bot = await make('Door fixture forget said only', 'ask'), token = ['D', '4821'].join('-');
  const original = `Keep token: ${token} with the plum ledger.`, masked = 'Keep token: «redacted 6 chars» with the plum ledger.';
  await run(bot, [say(original)], undefined, `Door turn ${++turn}. Where is the plum ledger?`);
  const [proposed] = await run(bot, [{ agents: '/api/internal/routine-requests', body: { fromBotId: bot.id, fromThreadId: bot.threadId, action: 'create',
    routine: { name: 'plum ledger review', instructions: 'Summarize the plum ledger.', schedule: { type: 'weekly', time: '09:00', weekdays: ['monday'] } } } }] as never);
  const ownerRead = async () => ((await api('GET', `/api/threads/${bot.threadId}/messages?limit=200`)).body?.messages ?? []) as Array<Record<string, any>>;
  const reply = (rows: Array<Record<string, any>>) => rows.find(row => row.role === 'bot' && row.kind === 'text' && String(row.text ?? '').startsWith('Keep token'));
  const card = (rows: Array<Record<string, any>>) => rows.find(row => row.card?.routineRequest)?.card;
  const before = storedOf(bot.threadId), readBefore = await ownerRead();
  const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'plum ledger', idempotencyKey: `${Date.now()}-door-said-only` });
  const after = storedOf(bot.threadId), readAfter = await ownerRead();
  const confirmed = await api('POST', `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: proposed?.result?.requestId, behavior: 'allow' });
  // The owner reads the original in private chat. The strict stored copy stays masked.
  expect({ unsettled, proposed: [proposed?.status, typeof proposed?.result?.requestId],
    control: { cardHolds: `${card(before)?.title} ${card(before)?.subtitle}`.includes('plum ledger'), ownerView: reply(readBefore)?.text, boundView: ownerTextOf(reply(before)), strict: reply(before)?.text },
    forgot: [forgot.status, forgot.body.messages, forgot.body.pending],
    line: after.find(row => row.role === 'user' && String(row.text ?? '').includes('Where is'))?.text?.replace(/^Door turn \d+\. /, ''),
    strict: reply(after)?.text, ownerView: reply(readAfter)?.text, boundView: ownerTextOf(reply(after)),
    card: { title: card(after)?.title, phrase: `${card(after)?.title} ${card(after)?.subtitle}`.includes('plum ledger') }, confirmed: confirmed.status })
    .toEqual({ unsettled: 0, proposed: [201, 'string'],
      control: { cardHolds: true, ownerView: original, boundView: original, strict: masked },
      forgot: [200, 2, expect.arrayContaining(['messages'])],
      // ADDENDUM 2 item 1 (:34511): the chat is not changed
      line: 'Where is the plum ledger?',
      strict: masked, ownerView: original, boundView: original,
      // MAIN-RULING :33963 (re-pinned :34205/:34213): the card loses the phrase and its Allow is held
      card: { title: 'Schedule “[forgotten] review”?', phrase: false }, confirmed: 409 });
}, 300000);

// r6 (Opus r5 Medium): a reply's action check keeps the words of each claim (claims[].text) and their place in the piece (span). The
// Inspector lists flagged claims from the owner's read (InspectorPanel.tsx unmatchedClaims): after a forget it reads the rewritten piece,
// so each claim's words and place follow the rewrite. One turn whose claim sits after the phrase in a piece that is not the reply row
// (the reply row itself never held the phrase; the phrase stands twice before the claim), one whose claim's words ("I sent") run into
// the phrase; the replies stay flagged.
// Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9, ADDENDUM 3 item 1 (MAIN-RULING :34511/:34571): the replies, their
// claims and their places stay byte-identical and flagged (the Inspector shows what it showed), and the replies that say the phrase leave the
// next engine input whole.
it("GUARD-FORGET-CLAIMS a Settings forget leaves a flagged reply, its action claims and their place byte-identical: the Inspector shows the same claims, the replies stay flagged, and the replies that say the phrase are no longer handed to the engine", async () => {
  const bot = await make('Door fixture forget claims', 'ask'), phrase = 'sent the quince binder';
  await run(bot, [], undefined, `Door turn ${++turn}. The fixture keeps teal ledgers.`); // a control line that says none of the phrase
  await run(bot, [{ say: `Ana has ${phrase} back. Ben has ${phrase} too. I sent it to Ana.` }, { then: 'Done for today.' }] as never);
  await run(bot, [say(`I ${phrase} to Ana.`)]);
  const ownerRead = async () => ((await api('GET', `/api/threads/${bot.threadId}/messages?limit=200`)).body?.messages ?? []) as Array<Record<string, any>>;
  const shown = (rows: Array<Record<string, any>>) => unmatchedClaims(rows as never).map(claim => [claim.sentence, claim.words]);
  const flagged = (rows: Array<Record<string, any>>) => rows.filter(row => row.actionCheck?.state === 'flagged').length;
  await expect.poll(async () => flagged(storedOf(bot.threadId)), { timeout: 30000 }).toBe(2);
  const pre = await keptTurn(bot), readBefore = await ownerRead(), before = storedOf(bot.threadId);
  const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase, idempotencyKey: `${Date.now()}-door-claims` });
  const after = storedOf(bot.threadId), readAfter = await ownerRead(), post = await keptTurn(bot);
  const pieceOf = (rows: Array<Record<string, any>>, reply: Record<string, any>, id: unknown) => String((rows.find(row => row.id === id) ?? reply).text ?? '');
  expect({ unsettled, control: shown(readBefore),
    forgot: [forgot.status, forgot.body.messages],
    shown: shown(readAfter), flagged: flagged(after),
    stored: after.flatMap(reply => (reply.actionCheck?.claims ?? []).map((claim: any) => claim.text === pieceOf(after, reply, claim.pieceId).slice(claim.span[0], claim.span[1]))),
    unchanged: JSON.stringify(after) === JSON.stringify(before), handed: [pre.has(phrase), post.has(phrase), post.has('The fixture keeps teal ledgers.')] })
    .toEqual({ unsettled: 0, control: [['I sent it to Ana.', 'I sent'], [`I ${phrase} to Ana.`, 'I sent']],
      forgot: [200, 3],
      shown: [['I sent it to Ana.', 'I sent'], [`I ${phrase} to Ana.`, 'I sent']], flagged: 2,
      stored: [true, true], unchanged: true, handed: [true, false, true] });
}, 300000);

it('W7-THREAD-MOUNT-PAUSED with memory paused, thread_search at the memory mount answers in plain words that memory is paused or off, with no content; with memory on it finds the line', async () => {
  const bot = await make('Door fixture thread mount', 'no-limits', 'memcoreflux');
  await fluxTurn(bot, bot.threadId, `Door turn ${++turn}. The fixture keeps saffron spindles.`);
  const ask = askTool('thread_search', { query: 'saffron spindles' }), status: number[] = [];
  let paused = { sent: 0, requests: [] as FluxRequest[] };
  try { status.push(await setMode('paused')); paused = await toolTurn(bot, ask, ownerLine(bot)); } finally { status.push(await setMode('active')); }
  const on = await toolTurn(bot, ask, ownerLine(bot));
  expect({ unsettled, status, paused: answered(paused.requests), on: JSON.stringify(answered(on.requests) ?? null).includes('saffron spindles') })
    .toEqual({ unsettled: 0, status: [200, 200], paused: { ok: false, result: 'Memory is paused or off: this tool did nothing and returned nothing. Tell the owner; they can turn memory on in Settings.' }, on: true });
}, 300000);
}

// r18 (Astra :11779, :12041 at thread-recall.ts:700): the paused/off gate is one site for the three thread tools (SITES.md); one entry per tool,
// each said by the engine on the turn route in every mode. thread_read opens the line thread_search released earlier in the same turn.
const THREAD_TOOLS = (words: string, line: string) => [
  { route: '/api/internal/memory/thread-search', body: { query: words } },
  { route: '/api/internal/memory/thread-list', body: {} },
  { route: '/api/internal/memory/thread-read', body: { message_id: line, direction: 'around' } }];
// r19: the in-flight row below says its lines in this row's bot (the workspace bot cap leaves no room for one more bot before the last row)
let toolsBot: Bot | undefined;
if (group === 'Threads') {
it('W7-THREAD-TOOLS-PAUSED with memory paused, capture only or off, thread_list and thread_read on the turn route answer MEMORY_NOT_ACTIVE with no content, as thread_search does; with memory on each answers', async () => {
  const bot = await make('Door fixture thread tools paused');
  toolsBot = bot;
  await run(bot, [], undefined, `Door turn ${++turn}. The fixture keeps saffron awnings.`);
  const line = (await rowsOf(bot)).find(row => String(row.text ?? '').includes('saffron awnings'))?.id ?? 'none';
  const seen = (call: Call | undefined) => { const said = JSON.stringify(call?.result ?? null); return [call?.status ?? 0, call?.result?.error ?? null, said.includes('saffron awnings') || said.includes(bot.threadId)]; };
  const answers: unknown[] = [], status: number[] = [];
  try {
    for (const mode of ['paused', 'capture', 'off']) { status.push(await setMode(mode)); answers.push((await run(bot, THREAD_TOOLS('saffron awnings', line))).map(seen)); }
  } finally { status.push(await setMode('active')); }
  const on = (await run(bot, THREAD_TOOLS('saffron awnings', line))).map(seen);
  expect({ unsettled, line: line !== 'none', status, answers, on })
    .toEqual({ unsettled: 0, line: true, status: [200, 200, 200, 200], answers: Array(3).fill(Array(3).fill([409, 'MEMORY_NOT_ACTIVE', false])), on: Array(3).fill([200, null, true]) });
}, 300000);

it('W7-THREAD-TOOLS-MOUNT-PAUSED with memory paused, capture only or off, thread_list and thread_read at the memory mount answer in plain words that memory is paused or off, with no content; with memory on each answers', async () => {
  const bot = await make('Door fixture thread tools mount', 'no-limits', 'memcoreflux');
  await fluxTurn(bot, bot.threadId, `Door turn ${++turn}. The fixture keeps saffron gables.`);
  const line = (await rowsOf(bot)).find(row => String(row.text ?? '').includes('saffron gables'))?.id ?? 'none';
  const list = askTool('thread_list', {}), read = [...askTool('thread_search', { query: 'saffron gables' }), ...askTool('thread_read', { message_id: line, direction: 'around' })];
  // the last tool answer of the turn (thread_read follows the thread_search that released its line)
  const last = async (plan: unknown[]) => { const { requests } = await toolTurn(bot, plan, ownerLine(bot)); return answered([requests[0]!, requests[requests.length - 1]!]); };
  const status: number[] = [], paused: unknown[] = [];
  try { for (const mode of ['paused', 'capture', 'off']) { status.push(await setMode(mode)); paused.push(await last(list), await last(read)); } } finally { status.push(await setMode('active')); }
  const on = [JSON.stringify(await last(list) ?? null).includes(bot.threadId), JSON.stringify(await last(read) ?? null).includes('saffron gables')];
  const words = { ok: false, result: 'Memory is paused or off: this tool did nothing and returned nothing. Tell the owner; they can turn memory on in Settings.' };
  expect({ unsettled, line: line !== 'none', status, paused, on })
    .toEqual({ unsettled: 0, line: true, status: [200, 200, 200, 200], paused: Array(6).fill(words), on: [true, true] });
}, 300000);

// r19 (Astra :12081, thread-recall.ts after the last await): memory is paused while a thread tool call already passed the route's mode gate and
// waits at its last await (the fixture holds index.ts host.yield, see beforeAll). Each tool on the turn route; thread_read follows the thread_search
// of the same turn that released its line, so only the read is held. Control: the same hold with memory left on answers with the line.
it('W7-THREAD-TOOLS-PAUSED-INFLIGHT memory paused while a thread_search, thread_list or thread_read waits at its last await: the call answers MEMORY_NOT_ACTIVE with no content; held with memory on it answers', async () => {
  const bot = toolsBot ?? await make('Door fixture thread tools paused');
  await run(bot, [], undefined, `Door turn ${++turn}. The fixture keeps saffron lintels.`);
  const line = (await rowsOf(bot)).find(row => String(row.text ?? '').includes('saffron lintels'))?.id ?? 'none';
  const [search, list, read] = THREAD_TOOLS('saffron lintels', line), hold = join(fixture.info.dataDir, 'thread-yield-hold');
  const seen = (call: Call | undefined) => { const said = JSON.stringify(call?.result ?? null); return [call?.status ?? 0, call?.result?.error ?? null, said.includes('saffron lintels') || said.includes(bot.threadId)]; };
  const held = async (plan: Array<{ route: string; body: unknown }>, pause: boolean) => {
    for (const file of [hold, `${hold}.waiting`]) rmSync(file, { force: true });
    writeFileSync(hold, String(plan.length - 1)); // the earlier calls of the plan pass; the last one waits
    const calls = run(bot, plan), status: number[] = [];
    try {
      await expect.poll(() => existsSync(`${hold}.waiting`), { timeout: 60000 }).toBe(true);
      if (pause) status.push(await setMode('paused'));
      rmSync(hold, { force: true });
      return { status, last: seen((await calls).at(-1)) };
    } finally { rmSync(hold, { force: true }); rmSync(`${hold}.waiting`, { force: true }); if (pause) status.push(await setMode('active')); }
  };
  const paused = [await held([search], true), await held([list], true), await held([search, read], true)];
  const on = [await held([search], false), await held([list], false), await held([search, read], false)];
  expect({ unsettled, line: line !== 'none', paused, on })
    .toEqual({ unsettled: 0, line: true, paused: Array(3).fill({ status: [200, 200], last: [409, 'MEMORY_NOT_ACTIVE', false] }), on: Array(3).fill({ status: [], last: [200, null, true] }) });
}, 300000);

// W7b crash row (DESIGN-MEMRAW-1025 section 10.1 W7, NEXT r6 item 3): the server stops while a reply said with memory paused is still open, and
// starts again on the same data folder. Two orders: (a) the design order, the server process is KILLED (SIGKILL, no shutdown code runs) while memory
// is still paused, and memory is turned on after the start; (b) memory turned on before an ordinary stop (SIGTERM), so the stop settles the open reply
// with memory on. Either way the paused reply is never captured. Kept last in the file: it restarts the shared server.
// Order (a) is a GUARD: it is GREEN on base 55df47ee8c too (in this layer nothing captures an open reply after a kill; the start catch-up that
// would read the flag comes with the cutover). The base RED and every mutant receipt come from order (b), field paused[1].
it('W7B-RESTART a reply said while memory is paused whose turn is cut by a server kill or stop and a start is not captured, whether memory is turned on after the start or before the stop; a line said after the start is', async () => {
  const bots = [await make('Door fixture restart paused'), await make('Door fixture restart resumed')];
  const words = ['russet hourglasses', 'russet sextants'], status: number[] = [], open: number[] = [], killed: unknown[] = [];
  const say = async (bot: Bot, text: string) => {
    writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ say: text }, { hold: `door-hold-never-${Date.now()}` }]));
    status.push((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status);
    await expect.poll(() => chatRowsHolding(text), { timeout: 60000 }).toBeGreaterThan(0);
  };
  const restart = async (kill: boolean) => {
    // a kill: the process ends at once, with its turn open; restart() then only starts the server again (stopFixtureServer skips an exited child)
    if (kill) { const child = fixture.child; const gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; killed.push(child.signalCode); }
    await restartFixture();
    headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': ((await (await fetch(fixture.info.url + '/api/desktop-secret')).json()) as { secret: string }).secret };
  };
  try {
    status.push(await setMode('paused'));
    // (a) the reply is in the chat, written while paused, and its turn is held open (the hold file is never written); the server stops and starts while paused
    await say(bots[0], `The fixture keeps ${words[0]}.`);
    open.push(terminalHolding(words[0]));
    await restart(true);
    status.push(await setMode('active'));
    // (b) the same, but memory is on again before the stop
    status.push(await setMode('paused'));
    await say(bots[1], `The fixture keeps ${words[1]}.`);
    open.push(terminalHolding(words[1]));
    status.push(await setMode('active'));
    await restart(false);
  } finally { status.push(await setMode('active')); }
  // control: after the second start a line said with memory on is captured, so 0 below is the flag, not a capture that never runs
  await run(bots[1], [{ say: 'The fixture keeps russet kettles.' }] as never, undefined);
  await expect.poll(() => capturedHolding('russet kettles'), { timeout: 30000 }).toBeGreaterThan(0);
  expect({ unsettled, status, open, killed, inChat: words.map(chatRowsHolding), paused: words.map(capturedHolding) })
    .toEqual({ unsettled: 0, status: [200, 202, 200, 200, 202, 200, 200], open: [0, 0], killed: ['SIGKILL'], inChat: [1, 1], paused: [0, 0] });
}, 300000);
}

// A1 (Astra q1025-memraw-forget r8 pass 1 on 2bce95220d): a room member's kept engine session ends at its next room dispatch after a forget,
// as the direct one does (index.ts prepareRoomMemory, memcoreSessionForgot). Two triggers, one per kind of forget: the bot's own note forget in
// its direct chat (a member of another room whose bot forgot nothing keeps resuming), and a Settings phrase forget of words the room session
// said (every chat is in its reach, so every bot's kept sessions end: store.ts forgetPhraseInChats, null reach; the other member's too).
/** One owner line in a room on an engine that keeps its session: whether the engine was told to resume. */
async function roomKept(bot: Bot, roomId: string, plan: unknown[] = []): Promise<boolean> {
  const before = results().length;
  await run(bot, plan as never, roomId);
  return results()[before]?.resumed === true;
}
if (group === 'Threads') {
// Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9 (MAIN-RULING :34511/:34571): the room's line is kept as said
// (rows 1), and the fresh session after the phrase forget is handed none of the words.
it('W-FORGET-SESSION-ROOM a forget ends the kept engine session of a room member that was handed the words, and the fresh session is handed none of them; after a note forget a member whose bot forgot nothing keeps resuming', async () => {
  const bot = await make('Door fixture room kept', 'no-limits', 'memcorekept'), still = await make('Door fixture room still', 'no-limits', 'memcorekept');
  const room = async (name: string, member: Bot) => (await api('POST', '/api/groups', { name, memberIds: [member.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: member.id } } })).body.group.id as string;
  const roomId = await room('Door kept room', bot), stillId = await room('Door still room', still);
  const [saved] = await run(bot, [save('The fixture keeps teal gimbals.', 'door-room-kept-forget')]);
  await roomKept(bot, roomId); await roomKept(still, stillId);
  const held = await roomKept(bot, roomId), stillHeld = await roomKept(still, stillId);
  // (a) the bot forgets its own note in its direct chat
  const [forgot] = await run(bot, [{ route: FORGET, body: { noteIds: [saved?.result?.noteId ?? 'none'] } }]);
  const note = [await roomKept(bot, roomId), await roomKept(bot, roomId)], stillNote = await roomKept(still, stillId);
  // (b) the room session says words, then the owner forgets them in Settings
  const words = 'vermilion-4471';
  await roomKept(bot, roomId, [{ say: `The room fixture says ${words}.` }]);
  const said = await roomKept(bot, roomId);
  const phrase = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-room-kept` });
  const fresh = results().length, phraseAfter = [await roomKept(bot, roomId), await roomKept(bot, roomId)];
  const handed = String(results()[fresh]?.prompt ?? '').includes(words);
  const stillPhrase = [await roomKept(still, stillId), await roomKept(still, stillId)];
  expect({ unsettled, forgot: [forgot?.status, forgot?.result?.notes], held, stillHeld, note, stillNote, said, phrase: [phrase.status, phrase.body?.messages > 0], phraseAfter, stillPhrase, rows: chatRowsHolding(words), handed })
    .toEqual({ unsettled: 0, forgot: [200, 1], held: true, stillHeld: true, note: [false, true], stillNote: true, said: true, phrase: [200, true], phraseAfter: [false, true], stillPhrase: [false, true], rows: 1, handed: false });
}, 300000);
}

// Row added by r10 (Opus r9 M1): the room path's write-time check. The owner forgets a note in Settings while a room turn that resumes the
// member's kept session waits inside the engine's sendTurn, before its write (memcoregate's session gate, as W-FORGET-RACE holds a direct turn).
// Rows added by r14 (Astra r10 S-FENCE): the same race with memory not active (Settings mode paused, off, capture). There the room turn takes the
// memory-off path (index.ts prepareRoomMemory returns before the receipt), so only the write fence (fenceRoomContextWithoutReceipt) can refuse it.
/** Whether the room line held at the engine's session gate while the owner forgot the note in Settings was sent on the kept session. */
async function raceRoom(mode: 'active' | 'paused' | 'off' | 'capture', words: string) {
  const instanceId = 'memcoregate', gate = join(fixture.info.dataDir, `${instanceId}-gate`), plan = join(fixture.info.dataDir, 'memcore-door-plan.json');
  const bot = await make(`Door fixture room race ${words}`, 'no-limits', instanceId);
  const roomId = (await api('POST', '/api/groups', { name: `Door race room ${mode}`, memberIds: [bot.id], setup: { bulletin: '', defaultResponder: { kind: 'member', botId: bot.id } } })).body.group.id as string;
  for (const file of [gate, `${gate}.waiting`]) rmSync(file, { force: true }); writeFileSync(gate, 'open');
  const [saved] = await run(bot, [save(`The fixture keeps ${words}.`, `door-race-room-${mode}`)]);
  const set = async (to: string) => (await api('POST', '/api/memory/action', { action: 'configure', mode: to })).status;
  const status: number[] = [];
  let held = false, walks = -1, sent = { status: 0 }, forgot = { status: 0 }, raced: boolean[] = [];
  try {
    if (mode !== 'active') status.push(await set(mode));
    // setup: a resumed kept session to race (a line may still start fresh while the last one's session report settles; held must end true)
    walks = activeWalks();
    await roomKept(bot, roomId); for (let tries = 0; tries < 4 && !held; tries++) held = await roomKept(bot, roomId);
    // r34 (r33 :13446): a setup that never reached a resumed session fails here, as setup, never at the row's fence assertion
    expect(held, 'setup: a room line before the race resumed the kept session').toBe(true);
    writeFileSync(plan, '[]'); for (const file of [gate, `${gate}.waiting`]) rmSync(file, { force: true });
    const before = results().length;
    sent = await api('POST', `/api/groups/${roomId}/messages`, { text: 'Held door turn.' });
    await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 60000 }).toBe(true);
    // the held turn has written nothing yet; the owner forgets the note in Settings now (no engine turn: the bot is busy in the room)
    forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [saved?.result?.noteId ?? 'none'], idempotencyKey: `${Date.now()}-door-race-room-${mode}` });
    writeFileSync(plan, '[]'); writeFileSync(gate, 'open');
    const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
    await expect.poll(busy, { timeout: 60000 }).toBe(false);
    raced = results().slice(before).filter(entry => (entry.prompt ?? '').includes('Held door turn')).map(entry => entry.resumed === true);
  } finally { writeFileSync(gate, 'open'); if (mode !== 'active') status.push(await set('active')); }
  // raced: one entry per engine send of the held line; [false] = it was sent, on a fresh session (an empty list would be a dropped line)
  return { unsettled, walks, posts: [sent.status], forgot: forgot.status, set: status, held, raced };
}
if (group === 'Threads') {
it.each([['paused', 'ochre gimbals'], ['off', 'sienna gimbals'], ['capture', 'taupe gimbals']] as const)('W-FORGET-RACE-ROOM-OFF memory %s: a note forgotten while a resumed room turn waits to be written is never sent on the kept session (write fence)', async (mode, words) => {
  expect(await raceRoom(mode, words))
    .toEqual({ unsettled: 0, walks: expect.any(Number), posts: [202], forgot: 200, set: [200, 200], held: true, raced: [false] });
}, 300000);

/** One owner line in a two-member room that @mentions the mate: whether the mate answered, and whether the engine was told to resume. */
async function mentionKept(roomId: string, mateName: string, members: Bot[]): Promise<[boolean, boolean]> {
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), '[]');
  const before = results().length;
  const posted = await api('POST', `/api/groups/${roomId}/messages`, { text: `@${mateName} Door turn ${++turn}.` });
  expect(posted.status, JSON.stringify(posted.body)).toBe(202);
  await expect.poll(() => results().length, { timeout: 60000 }).toBeGreaterThan(before);
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.some((entry: any) => members.some(member => member.id === entry.id) && entry.busy === true);
  await expect.poll(busy, { timeout: 60000 }).toBe(false);
  return [(results()[before]?.prompt ?? '').includes(`as ${mateName}`), results()[before]?.resumed === true];
}
/** A room of `lead` and `mate` (default responder `lead`), with the owner-picked folder or without one. */
async function sharedRoom(tag: string, lead: Bot, mate: Bot, withFolder: boolean) {
  const folder = join(fixture.info.dataDir, `door-shared-${tag}-${Date.now()}`); mkdirSync(folder, { recursive: true });
  const roomId = (await api('POST', '/api/groups', { name: `Door shared room ${tag}`, memberIds: [lead.id, mate.id] })).body.group.id as string;
  const setup = await api('PATCH', `/api/groups/${roomId}/setup`, { action: 'complete', cwd: withFolder ? folder : null, bulletin: '', defaultResponder: { kind: 'member', botId: lead.id } });
  return { roomId, setup: [setup.status, setup.body?.group?.cwd ?? null], folder: withFolder ? folder : null };
}
const memoryMode = async (to: string) => (await api('POST', '/api/memory/action', { action: 'configure', mode: to })).status;
/** A lead and a mate of their own on the engine that keeps its session, for one shared-room row (a pair reused across rows carries one row's
 * sessions and forgets into the next row's setup); dropPair removes the row's room and both bots after it (a workspace holds at most 100). */
const freshPair = async (tag: string, instanceId = 'memcorekept') => ({ lead: await make(`DoorShared${tag}Lead`, 'no-limits', instanceId), mate: await make(`DoorShared${tag}Mate`, 'no-limits', instanceId), mateName: `DoorShared${tag}Mate` });
async function dropPair(roomId: string | undefined, pair: { lead: Bot; mate: Bot }) {
  if (roomId) await api('DELETE', `/api/groups/${roomId}`);
  for (const bot of [pair.lead, pair.mate]) await api('DELETE', `/api/bots/${bot.id}`);
}

// H1 (Opus q1025-memraw-forget r9): the room's kept session is keyed per room thread + engine (index.ts roomRetainedKey), not per member.
// W-ROOM-SESSION-SHARED (r14 rows, r15 mode rows) records which rooms share it. With memory active a member never resumes a session another
// member answered on: without a folder the pooled audience moves (audience-changed), with the owner's folder the retained-session proof ends it
// (the session holds the other member's memory view). With memory paused, off or capture and the owner's folder, the two members DO share
// it (no view moves). These rows are a record of that fixture state, not a fix witness: the fix witness is W-FORGET-SESSION-ROOM-SHARED below.
it.each([['without a folder', 'active', false], ['with a folder', 'active', true], ['without a folder', 'off', false], ['with a folder', 'paused', true],
  ['with a folder', 'off', true], ['with a folder', 'capture', true]] as const)('W-ROOM-SESSION-SHARED %s, memory %s: whether two members on one engine share the kept room session', async (_shape, mode, withFolder) => {
  const tag = `${withFolder ? 'Folder' : 'Plain'}${mode[0]!.toUpperCase()}${mode.slice(1)}`;
  const pair = await freshPair(tag), { lead, mate, mateName } = pair;
  let roomId: string | undefined;
  const status: number[] = [];
  if (mode !== 'active') status.push(await memoryMode(mode));
  try {
    const room = await sharedRoom(tag, lead, mate, withFolder); roomId = room.roomId;
    const mateFirst = await mentionKept(room.roomId, mateName, [lead, mate]), mateAgain = await mentionKept(room.roomId, mateName, [lead, mate]);
    const leadTurns = [await roomKept(lead, room.roomId), await roomKept(lead, room.roomId)];
    const mateBack = await mentionKept(room.roomId, mateName, [lead, mate]);
    const shared = mode !== 'active' && withFolder;
    expect({ unsettled, set: status, setup: room.setup, mateFirst, mateAgain, leadTurns, mateBack })
      .toEqual({ unsettled: 0, set: mode === 'active' ? [] : [200], setup: [200, room.folder], mateFirst: [true, false], mateAgain: [true, true], leadTurns: [shared, true], mateBack: [true, shared] });
  } finally { if (mode !== 'active') await memoryMode('active'); await dropPair(roomId, pair); }
}, 300000);

// H1 fix witness (r15): in a room whose two members share the kept session on one engine (memory paused, off or capture, owner's folder), the
// owner forgets one member's note in Settings; the OTHER member's next room line must not resume the shared session (it may hold the note's
// words: the forgetting member answered on it). The check asks every member's note count on its own key (index.ts memcoreRoomForgot), not
// only the dispatching bot's. Both directions: the lead's note forgotten then the mate speaks, and the mate's note forgotten then the lead speaks.
it.each([['paused', 'lead'], ['off', 'lead'], ['capture', 'lead'], ['off', 'mate']] as const)('W-FORGET-SESSION-ROOM-SHARED memory %s, %s note forgotten: the other member on the same engine does not resume the shared room session', async (mode, whose) => {
  const tag = `Fgt${mode[0]!.toUpperCase()}${mode.slice(1)}${whose === 'lead' ? 'L' : 'M'}`;
  const pair = await freshPair(tag), { lead, mate, mateName } = pair;
  let roomId: string | undefined;
  const owner = whose === 'lead' ? lead : mate;
  const [saved] = await run(owner, [save(`The fixture keeps ${mode} ${whose} gimbals.`, `door-shared-${tag}`)]);
  const status: number[] = [];
  status.push(await memoryMode(mode));
  try {
    const room = await sharedRoom(tag, lead, mate, true); roomId = room.roomId;
    // setup: the session is shared (the other member resumes what the forgetting member answered on last)
    const other = whose === 'lead' ? async () => mentionKept(room.roomId, mateName, [lead, mate]) : async () => [true, await roomKept(lead, room.roomId)] as [boolean, boolean];
    const self = whose === 'lead' ? async () => [true, await roomKept(lead, room.roomId)] as [boolean, boolean] : async () => mentionKept(room.roomId, mateName, [lead, mate]);
    await other(); await self();
    const shared = await other(); await self();
    const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [saved?.result?.noteId ?? 'none'], idempotencyKey: `${Date.now()}-door-shared-${tag}` });
    const after = [await other(), await other()];
    expect({ unsettled, set: status, setup: room.setup, saved: saved?.status, shared, forgot: forgot.status, after })
      .toEqual({ unsettled: 0, set: [200], setup: [200, room.folder], saved: 200, shared: [true, true], forgot: 200, after: [[true, false], [true, true]] });
  } finally { await memoryMode('active'); await dropPair(roomId, pair); }
}, 300000);

// The member whose note is forgotten left the room after it answered on the shared session (index.ts memcoreRoomSessionMembers): the lead's
// next line still does not resume it. Control: leaving alone does not end the session (the lead resumes once before the forget).
it('W-FORGET-SESSION-ROOM-SHARED memory off, a member that left the room: its forgotten note still ends the shared room session', async () => {
  const tag = 'FgtLeft';
  const pair = await freshPair(tag), { lead, mate, mateName } = pair;
  let roomId: string | undefined;
  const [saved] = await run(mate, [save('The fixture keeps departed gimbals.', `door-shared-${tag}`)]);
  const status = [await memoryMode('off')];
  try {
    const room = await sharedRoom(tag, lead, mate, true); roomId = room.roomId;
    await roomKept(lead, room.roomId); await mentionKept(room.roomId, mateName, [lead, mate]);
    const shared = await roomKept(lead, room.roomId); await mentionKept(room.roomId, mateName, [lead, mate]);
    const left = await api('PATCH', `/api/groups/${room.roomId}`, { memberIds: [lead.id] });
    const stillKept = await roomKept(lead, room.roomId);
    const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [saved?.result?.noteId ?? 'none'], idempotencyKey: `${Date.now()}-door-shared-${tag}` });
    const after = [await roomKept(lead, room.roomId), await roomKept(lead, room.roomId)];
    expect({ unsettled, set: status, setup: room.setup, saved: saved?.status, shared, left: [left.status, left.body?.group?.memberIds], stillKept, forgot: forgot.status, after })
      .toEqual({ unsettled: 0, set: [200], setup: [200, room.folder], saved: 200, shared: true, left: [200, [lead.id]], stillKept: true, forgot: 200, after: [false, true] });
  } finally { await memoryMode('active'); await dropPair(roomId, pair); }
}, 300000);

// Astra q1025-memraw-forget 58a5a762dc (:11925) / Opus r15 self-review M-r15a: the room write fence (index.ts fenceRoomContextWithoutReceipt,
// memcoreRoomForgot) asks every member of the shared session, not only the member whose turn writes. Two members on the gated engine share the
// kept session (memory paused, off or capture, owner's folder); the other member answered on it last; one member's resumed line is held at the
// engine's session gate (dispatch already decided to resume); the owner forgets the OTHER member's note in Settings; the gate opens. The held
// line must not be sent on the kept session. The dispatch reset cannot catch it: the forget lands after dispatch, so only the write fence can.
it.each([['paused', 'lead'], ['off', 'lead'], ['capture', 'lead'], ['off', 'mate']] as const)('W-FORGET-RACE-ROOM-SHARED memory %s, %s note forgotten while the other member\'s resumed line waits to be written: the held line is never sent on the shared session', async (mode, whose) => {
  const tag = `Race${mode[0]!.toUpperCase()}${mode.slice(1)}${whose === 'lead' ? 'L' : 'M'}`, instanceId = 'memcoregate';
  const gate = join(fixture.info.dataDir, `${instanceId}-gate`), plan = join(fixture.info.dataDir, 'memcore-door-plan.json');
  for (const file of [gate, `${gate}.waiting`]) rmSync(file, { force: true }); writeFileSync(gate, 'open');
  const pair = await freshPair(tag, instanceId), { lead, mate, mateName } = pair;
  let roomId: string | undefined;
  const owner = whose === 'lead' ? lead : mate;
  const [saved] = await run(owner, [save(`The fixture keeps ${mode} ${whose} race gimbals.`, `door-shared-${tag}`)]);
  const status = [await memoryMode(mode)];
  try {
    const room = await sharedRoom(tag, lead, mate, true); roomId = room.roomId;
    // `held` speaks the held line; `noted` is the member whose note is forgotten, and it answers on the shared session last
    const mateTurn = async () => mentionKept(room.roomId, mateName, [lead, mate]), leadTurn = async () => [true, await roomKept(lead, room.roomId)] as [boolean, boolean];
    const [held, noted] = whose === 'lead' ? [mateTurn, leadTurn] : [leadTurn, mateTurn];
    await held(); await noted();
    let shared = await held(); for (let tries = 0; tries < 3 && !shared[1]; tries++) { await noted(); shared = await held(); } await noted(); // a line may start fresh while the last one's session report settles
    writeFileSync(plan, '[]'); for (const file of [gate, `${gate}.waiting`]) rmSync(file, { force: true });
    const before = results().length;
    const sent = await api('POST', `/api/groups/${room.roomId}/messages`, { text: `${whose === 'lead' ? `@${mateName} ` : ''}Held door turn.` });
    await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 60000 }).toBe(true);
    // the held line has written nothing yet; the owner forgets the other member's note in Settings now
    const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', noteIds: [saved?.result?.noteId ?? 'none'], idempotencyKey: `${Date.now()}-door-race-shared-${tag}` });
    writeFileSync(plan, '[]'); writeFileSync(gate, 'open');
    const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.some((entry: any) => [lead.id, mate.id].includes(entry.id) && entry.busy === true);
    await expect.poll(busy, { timeout: 60000 }).toBe(false);
    const raced = results().slice(before).filter(entry => (entry.prompt ?? '').includes('Held door turn')).map(entry => entry.resumed === true);
    // r18 (Opus r16 M3): the held line is still answered, once, on a new session (the fence refuses the kept session's write and the turn is
    // rebuilt); a turn that ended with the line never sent would also have "not resumed".
    expect({ unsettled, set: status, setup: room.setup, saved: saved?.status, shared, posts: [sent.status], forgot: forgot.status, raced })
      .toEqual({ unsettled: 0, set: [200], setup: [200, room.folder], saved: 200, shared: [true, true], posts: [202], forgot: 200, raced: [false] });
  } finally { writeFileSync(gate, 'open'); await memoryMode('active'); await dropPair(roomId, pair); }
}, 300000);

// r21 (r19 self-review M2, F-R20): the in-flight row above sets memory paused only; here capture only and off are set while a thread_search,
// thread_list or thread_read waits at its last await (same hold as W7-THREAD-TOOLS-PAUSED-INFLIGHT), on a bot of its own. Kept after every
// restart row: three more held turns per mode before W7B-RESTART made its post-kill paused reply never land in the full file (r21 runs/diagC,
// diagD: also with paused three times, so the count of held turns, not the mode, moves it; carried F-R21). Control: the same hold with memory on.
it('W7-THREAD-TOOLS-INFLIGHT-CAPTURE-OFF memory set to capture only or off while a thread_search, thread_list or thread_read waits at its last await: the call answers MEMORY_NOT_ACTIVE with no content; held with memory on it answers', async () => {
  // Capture and off revoke the active turn. Confirm its close so the next call can reach its own hold.
  const bot = await make('Door fixture thread tools inflight modes', 'no-limits', 'memcoreseen');
  await run(bot, [], undefined, `Door turn ${++turn}. The fixture keeps saffron lintels.`);
  const line = (await rowsOf(bot)).find(row => String(row.text ?? '').includes('saffron lintels'))?.id ?? 'none';
  const [search, list, read] = THREAD_TOOLS('saffron lintels', line), hold = join(fixture.info.dataDir, 'thread-yield-hold');
  const seen = (call: Call | undefined) => { const said = JSON.stringify(call?.result ?? null); return [call?.status ?? 0, call?.result?.error ?? null, said.includes('saffron lintels') || said.includes(bot.threadId)]; };
  const held = async (plan: Array<{ route: string; body: unknown }>, mode?: string) => {
    const beforeTools = 'thread-before-tools', dispatch = join(fixture.info.dataDir, beforeTools);
    // Dispatch without a recall receipt. Reopen memory before the real tool enters its route.
    expect(await setMode('paused')).toBe(200);
    writeFileSync(dispatch, '1');
    writeFileSync(hold, String(plan.length - 1)); // the earlier calls of the plan pass; the last one waits
    const calls = run(bot, [{ beforeTools }, ...plan]), status: number[] = [];
    const settled = calls.catch(() => {});
    let active = false;
    try {
      await expect.poll(() => existsSync(`${dispatch}.waiting`), { timeout: 60000 }).toBe(true);
      expect(await setMode('active')).toBe(200);
      active = true;
      rmSync(dispatch, { force: true });
      await expect.poll(() => existsSync(`${hold}.waiting`), { timeout: 60000 }).toBe(true);
      if (mode) status.push(await setMode(mode));
      rmSync(hold, { force: true });
      return { status, last: seen((await calls).at(-1)) };
    } finally {
      for (const file of [dispatch, `${dispatch}.waiting`, hold, `${hold}.waiting`]) rmSync(file, { force: true });
      if (mode) status.push(await setMode('active'));
      else if (!active) await setMode('active');
      await settled;
    }
  };
  const cells: unknown[] = [];
  for (const mode of ['capture', 'off']) cells.push(mode, await held([search], mode), await held([list], mode), await held([search, read], mode));
  const on = [await held([search]), await held([list]), await held([search, read])];
  expect({ unsettled, line: line !== 'none', cells, on })
    .toEqual({ unsettled: 0, line: true, cells: ['capture', 'off'].flatMap(mode => [mode, ...Array(3).fill({ status: [200, 200], last: [409, 'MEMORY_NOT_ACTIVE', false] })]), on: Array(3).fill({ status: [], last: [200, null, true] }) });
}, 300000);

// Rows added by lane q1025-memraw-cutover after its Opus self-review (H1-H4 of the held saves and the workspace notes, D4).
it('W-D4-HELD-CUT a held save stays approvable after a later note is forgotten; a forgotten or declined save sent again with its own call is refused, nothing is held again', async () => {
  const ask = await make('Door fixture held cut', 'ask');
  // each body is built once, so a resend carries the call time of its first attempt, as the memory mount sends it
  const a = save('The fixture keeps amber trowels.', 'door-cut-a'), b = save('The fixture keeps amber spades.', 'door-cut-b'), c = save('The fixture keeps amber rakes.', 'door-cut-c');
  const [heldA, heldB, heldC] = await run(ask, [a, b, c]);
  const act = (body: object) => api('POST', '/api/memory/action', body);
  const approvedB = await act({ action: 'held-approve', heldIds: [heldB?.result?.heldId ?? 'none'] });
  const forgotB = await act({ action: 'notes-forget', noteIds: [approvedB.body.results?.[0]?.noteId ?? 'n_000000000000'] });
  const approvedA = await act({ action: 'held-approve', heldIds: [heldA?.result?.heldId ?? 'none'] });
  const declinedC = await act({ action: 'held-decline', heldIds: [heldC?.result?.heldId ?? 'none'] });
  const [againB, againC, found] = await run(ask, [b, c, find('amber')]);
  const waiting = ((await act({ action: 'notes-list', botId: ask.id })).body.waiting ?? []).map((row: any) => row.text);
  expect({ unsettled, forgotB: forgotB.body.notes, approvedA: [approvedA.body.results?.[0]?.error, typeof approvedA.body.results?.[0]?.noteId], declinedC: declinedC.body.results?.[0]?.declined,
    again: [againB?.status, String(againB?.result?.error ?? '').split(':')[0], againC?.status, String(againC?.result?.error ?? '').split(':')[0]], found: texts(found), waiting })
    .toEqual({ unsettled: 0, forgotB: 1, approvedA: [undefined, 'string'], declinedC: true, again: [409, 'MEMORY_SAVE_TOO_LATE', 409, 'MEMORY_SAVE_TOO_LATE'], found: ['The fixture keeps amber trowels.'], waiting: [] });
}, 240000);

it("W-D4-REMEMBER-FORGET the owner's memory_forget in a chat removes a Settings line, and a kept engine session of another bot that was handed it is ended", async () => {
  const bot = await make('Door fixture remember forget', 'no-limits', 'memcoreseen'), kept = await make('Door fixture remember kept', 'no-limits', 'memcorekept');
  await keptTurn(kept);
  const line = { action: 'remember', actionId: 'door-d4-remember-forget', text: 'The fixture keeps ochre canoes.' };
  expect((await api('POST', '/api/memory/action', line)).status).toBe(200);
  const handed = await keptTurn(kept);
  const forgot = await turnOf(bot, [{ route: FORGET, body: { phrase: 'ochre canoes', idempotencyKey: `${Date.now()}-door-d4-rf` } }]);
  const after = await keptTurn(kept), next = await turnOf(bot, [find('ochre canoes')]);
  // MAIN-RULING :14148 (1): the asking turn is stopped by its own forget, so its call is not answered; the forget's effect is read after
  expect({ unsettled, handed: [handed.resumed, handed.has('ochre canoes')], forgot: forgot.calls.length, after: [after.resumed, after.has('ochre canoes')],
    next: [next.prompt.includes('ochre canoes'), texts(next.calls[0])] })
    .toEqual({ unsettled: 0, handed: [true, true], forgot: 1, after: [false, false], next: [false, []] });
}, 300000);
}


// _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1 and ADDENDUM 4 item 5 (MAIN-RULING :34511/:34571): a Forget leaves the owner's line as
// said and records its id in messages.db for the one engine-input filter, so "the forget reached the chat" is that record, read through the
// product's own filter (forget-refs.ts forgottenForEngine), and the line still reads as said.
const lineRecorded = async (bot: Bot, said: string) => {
  const line = (await rowsOf(bot)).find(row => row.text === said), db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return line !== undefined && forgottenForEngine(db, bot.threadId).message(line.id); } finally { db.close(); }
};
// The same proof for a line found by its words (a line an older build grew, or one too long to restate): every chat line of the bot holding
// the words is recorded, and there is at least one.
const wordsRecorded = async (bot: Bot, words: string) => {
  const lines = (await rowsOf(bot)).filter(row => row.text?.includes(words)), db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { const forgotten = forgottenForEngine(db, bot.threadId); return lines.length > 0 && lines.every(line => forgotten.message(line.id)); } finally { db.close(); }
};
// DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1 (MAIN-RULING :34571): the kept chat line is the one owner of the words a Forget leaves in
// messages.db, so a byte scan keeps every other place. Each picture of the file is walked from sqlite_schema (testing/sqlite-page-places.ts):
// the file as it is (old bytes under a page the log already replaced are still a copy) and the file with the newest frame of the current log
// generation (the header's salts) up to its last commit frame laid over each page (a reader never sees frames after it, so those are
// walked as raw frames below). Every place that is not a cell or overflow page of the messages table (a free page, a
// gap, a tail, a row of any other table, such as memory_source_versions) is a copy, and so is every other frame of the log holding the words.
// The excuse holds only for lines the Forget recorded: a row of messages holding the words whose id the product filter does not hold is a copy.
function copiesBesideKeptChat(words: string, dir = fixture.info.dataDir, retained?: { row: Buffer; frames: string[] }): string[] {
  const mdb = join(dir, 'messages.db');
  const main = existsSync(mdb) ? readFileSync(mdb) : Buffer.alloc(0), log = existsSync(`${mdb}-wal`) ? readFileSync(`${mdb}-wal`) : Buffer.alloc(0);
  const size = main.length >= 100 ? (main.readUInt16BE(16) === 1 ? 65536 : main.readUInt16BE(16)) : log.length >= 32 ? log.readUInt32BE(8) : 4096;
  const frames: Array<{ page: number; at: number; current: boolean }> = [];
  for (let frame = 0; 32 + (frame + 1) * (24 + size) <= log.length; frame++) {
    const head = 32 + frame * (24 + size);
    frames.push({ page: log.readUInt32BE(head), at: head + 24, current: log.readUInt32BE(head + 8) === log.readUInt32BE(16) && log.readUInt32BE(head + 12) === log.readUInt32BE(20) });
  }
  const newest = new Map<number, number>();
  const committed = frames.reduce((last, frame, n) => frame.current && log.readUInt32BE(32 + n * (24 + size) + 4) > 0 ? n : last, -1);
  frames.forEach((frame, n) => { if (frame.current && n <= committed) newest.set(frame.page, n); });
  let pages = Math.floor(main.length / size);
  for (const page of newest.keys()) pages = Math.max(pages, page);
  const image = Buffer.alloc(pages * size);
  main.copy(image);
  for (const [page, n] of newest) log.copy(image, (page - 1) * size, frames[n]!.at, frames[n]!.at + size);
  const beside = (name: string, file: Buffer) => sqlitePagePlaces(file).find(words).filter(place => !/:(cell|overflow) of messages$/.test(place)).map(place => `${name} ${place}`);
  const found = [...beside('messages.db', main), ...beside('messages.db+log', image)];
  frames.forEach((frame, n) => {
    const latest = newest.get(frame.page), page = log.subarray(frame.at, frame.at + size);
    if (latest === n || !page.includes(words)) return;
    const copy = `messages.db-wal frame ${n} (${frame.current ? 'older' : 'stale generation'} copy of page ${frame.page})`;
    // Only the recorded chat row (adjacent text and JSON, including its id) may recur in an older frame of its own page.
    const at = retained ? page.indexOf(retained.row) : -1;
    if (retained && frame.current && latest !== undefined && n < latest && at >= 0
      && image.subarray((frame.page - 1) * size, frame.page * size).includes(retained.row)
      && !page.subarray(0, at).includes(words) && !page.subarray(at + retained.row.length).includes(words)) retained.frames.push(copy);
    else found.push(copy);
  });
  return [...new Set([...found, ...unrecordedLines(words, dir)])];
}
async function copiesOnceLogSettled(words: string, bot: Bot, said: string): Promise<string[]> {
  const dir = fixture.info.dataDir, db = new DatabaseSync(join(dir, 'messages.db'), { readOnly: true });
  let row: Buffer | undefined;
  try {
    const line = db.prepare("SELECT id, text || json AS stored FROM messages WHERE thread_id=? AND role='user' AND text=?").get(bot.threadId, said);
    if (line && forgottenForEngine(db, bot.threadId).message(String(line.id))) row = Buffer.from(String(line.stored));
  } finally { db.close(); }
  const until = Date.now() + 5_000;
  for (;;) {
    const frames: string[] = [];
    const found = copiesBesideKeptChat(words, dir, row && { row, frames });
    if (found.length || !frames.length || Date.now() >= until) return [...found, ...frames];
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
// Every row of messages holding the words (text or json, any chat) whose id the product filter (forget-refs.ts forgottenForEngine) does not hold.
function unrecordedLines(words: string, dir = fixture.info.dataDir): string[] {
  const db = new DatabaseSync(join(dir, 'messages.db'), { readOnly: true });
  try {
    return (db.prepare("SELECT id, thread_id AS thread FROM messages WHERE instr(CAST(text AS TEXT), ?) > 0 OR instr(CAST(json AS TEXT), ?) > 0").all(words, words) as Array<{ id: string; thread: string }>)
      .filter(row => !forgottenForEngine(db, row.thread).message(row.id)).map(row => `messages row ${row.id} not recorded`);
  } finally { db.close(); }
}
if (group === 'Recovery') {
// Opus r6 Low (q1026-wipreds): a control row for the byte scan's walk of the file as it is. A scratch messages.db (no server) keeps the words in
// a row of another table in the main file only; the log holds the newer committed copy of that page without them (secure_delete zeroes the old
// cell), so the log-over-file picture and the raw frames are clean and only the as-is walk can report the old bytes the next checkpoint
// overwrites. Dropping that walk from copiesBesideKeptChat turns this row RED.
it('SCAN-ASIS the byte scan reports a copy that lives only in the main file under a page the log already replaced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'door-scan-asis-')), db = new DatabaseSync(join(dir, 'messages.db'));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA secure_delete=ON; CREATE TABLE messages(id TEXT PRIMARY KEY, thread_id TEXT, text TEXT, json TEXT); CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes(body) VALUES('The fixture keeps teal ratchets.')");
    db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    db.exec("UPDATE notes SET body='The fixture keeps nothing.'");
    const has = (name: string) => readFileSync(join(dir, name)).includes('teal ratchets');
    expect({ main: has('messages.db'), log: has('messages.db-wal'), copies: copiesBesideKeptChat('teal ratchets', dir) }, 'SCAN-ASIS')
      .toEqual({ main: true, log: false, copies: [expect.stringMatching(/^messages\.db page \d+:cell of notes$/)] });
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
// q1025-memraw-forget r36, Astra/Fable 93c1f4649a H3 (rev 5d step 4/6, crash table "log row"). Entry: the shipped tool route of a started
// server (a real owner turn's memory_forget {words}). A second connection holds a read transaction on messages.db, so step 4's log scrub
// fails, and a trigger the row creates refuses only the log row (bot_id ''), so the log debt cannot be written. The word-free call row is
// then the next start's only debt: it must stay, and the gate must stay shut (no later turn of any bot is served) until a restart.
// Base 93c1f4649a: step 6 deletes the call row anyway and the gate opens, so the next turn is served and nothing owes the log.
// It leaves the gate stuck: it sits right before W-START-PURGE-UNREADABLE, whose SIGKILL and start end that process.
it('D2-LOGROW a words forget whose log scrub fails and whose log row cannot be written keeps its call row for the next start and serves no later turn', async () => {
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture d2 logrow');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture d2 logrow', 'no-limits', 'memcoreseen');
  const mdb = join(fixture.info.dataDir, 'messages.db');
  const sql = (text: string) => { const db = new DatabaseSync(mdb); try { db.exec('PRAGMA busy_timeout=20000'); db.exec(text); } finally { db.close(); } };
  const callRows = () => { const db = new DatabaseSync(mdb, { readOnly: true });
    try { return Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id=?`).get(bot.id) as { n: number }).n); } finally { db.close(); } };
  let reader: DatabaseSync | undefined;
  try {
    await run(bot, [], undefined, 'The vermilion spools are mine.');
    // the product's own DDL (forget-one.ts OWED_DDL); a log row an earlier row left is removed so this forget's own write is the one tested
    sql(`DELETE FROM transcript_index_state WHERE ${isOwedLog('OLD').replace(/OLD\./g, '')};`
      + ` CREATE TRIGGER d2_logrow BEFORE INSERT ON transcript_index_state WHEN ${isOwedLog('NEW')} BEGIN SELECT RAISE(ABORT,'d2 fixture: the log row cannot be written'); END;`);
    reader = new DatabaseSync(mdb);
    reader.exec('BEGIN'); reader.prepare('SELECT count(*) AS n FROM sqlite_schema').get();
    writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['vermilion spools'] } }]));
    const sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    const chatForgotten = async () => await lineRecorded(bot, 'The vermilion spools are mine.') && !JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body).includes('[forgotten]');
    for (const until = Date.now() + 30000; !(await chatForgotten()) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
    // Keep the reader through debt settlement, when the trigger has refused the log row.
    expect(await forgetEnded(bot, 20000)).not.toBe('timeout');
    const rows = callRows();
    reader.exec('ROLLBACK'); reader.close(); reader = undefined;
    writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([]));
    const { result } = await probeTurn(bot);
    expect({ sent, chat: await chatForgotten(), callRows: rows, served: result !== undefined }, 'D2-LOGROW after the forget')
      .toEqual({ sent: 202, chat: true, callRows: 1, served: false });
  } finally {
    if (reader) { reader.exec('ROLLBACK'); reader.close(); }
    sql('DROP TRIGGER IF EXISTS d2_logrow;');
  }
}, 300000);
}

// Astra q1025-memraw-forget 8ada18e947 High (rev 5d section 6 deletions): the switch-on start opened the core file through the late phrase log
// (index.ts setLateForgetLog), uncaught, so a damaged core file whose 1.0.24 purge state cannot be read stopped the start before any turn
// (memcore/index.ts LATE_FORGET_UNREADABLE: the damaged file is kept, nothing is rebuilt over the owed purge). With that log deleted the start
// must still stop there (memory/routes.ts memcoreOpenAtStart). The fixture stops the server, keeps a purge owed in the core file (the
// product's own DDL, memcore/legacy-v14.ts PURGE_OWED_SCHEMA) and breaks that table's root page, then starts with the switch on. Kept last
// in the file: it restarts the shared server, and drops the damaged file afterwards so the server ends running.
const corePath = () => join(fixture.info.dataDir, 'memcore.db');
const damagedCores = () => readdirSync(fixture.info.dataDir).filter(name => /^memcore\.db\.corrupt-\d+$/.test(name));
const setAside = () => damagedCores().length;
const startWithSwitch = async (on: boolean) => {
  if (on) rmSync(join(fixture.info.dataDir, 'memcore-switch-off'), { force: true }); else writeFileSync(join(fixture.info.dataDir, 'memcore-switch-off'), '1');
  await restartFixture();
  try { headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': ((await (await fetch(fixture.info.url + '/api/desktop-secret')).json()) as { secret: string }).secret }; }
  catch (error) { console.log(`start failed; server log tail\n${existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, 'utf8').split('\n').slice(-40).join('\n') : 'no log'}`); throw error; }
};
if (group === 'Recovery') {
// FABLE q1025-memraw-forget 697db13d9b :13714 carried High, root cause FINDING r41 / MAIN-RULING :13731 (forget-one.ts OWED): the start after
// a words forget must open the owner's memory, not set it aside. The forget's own call-row table sits in messages.db beside the memory
// schema; a name in the memory_ namespace is one object the memory schema check (memory/schema.ts validateMemorySchema) does not know, so
// every start after the first words forget logged "memory set aside" (MEMORY_SCHEMA_UNSUPPORTED, rescue copy) and no turn got its memory
// mount. Entry: the shipped tool route of a started server (a real owner turn's memory_forget {words}), a clean restart on the same data
// folder, then a real owner turn with a memory_search. Base 697db13d9b: the start logs "memory set aside" and the turn has no memory mount.
it('C1-RESTART-MEMORY the start after a words forget opens the memory: no "memory set aside", and the next turn gets its memory mount', async () => {
  await startWithSwitch(true); // a fresh start: D2-LOGROW before it leaves the forget gate shut on purpose (its owed row is finished by this start)
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture c1 restart');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture c1 restart', 'no-limits', 'memcoreseen');
  try {
  await run(bot, [], undefined, 'The saffron levers are mine.');
  // the forget stops its own turn (forget-one.ts stopFirst), so that turn's engine gets a bare 409: the forget is seen in the chat instead
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['saffron levers'] } }]));
  expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status).toBe(202);
  const chatForgotten = async () => await lineRecorded(bot, 'The saffron levers are mine.') && !JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body).includes('[forgotten]');
  for (const until = Date.now() + 30000; !(await chatForgotten()) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
  const forgot = await chatForgotten();
  await startWithSwitch(true);
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ route: SEARCH, body: { query: 'levers' } }]));
  const before = results().length;
  const sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
  for (const until = Date.now() + 60000; results().length === before && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
  const after = results()[before];
  expect({ forgot, sent, aside: readFileSync(fixture.info.logPath, 'utf8').includes('memory set aside'), turn: after ? after.error ?? after.calls[0]?.status : 'no turn' }, 'C1-RESTART-MEMORY the start after the forget')
    .toEqual({ forgot: true, sent: 202, aside: false, turn: 200 });
  } finally { await api('DELETE', `/api/bots/${bot.id}`); }
}, 300000);
// ASTRA :13782 / FABLE :13783 High, MAIN-RULING :13796: a words forget leaves its two tables in messages.db (forget_owed, forgotten_phrases),
// and the installation snapshot refuses every table it does not know, so after one words forget the owner can make no backup and restore
// none. Entry: the shipped tool route of a started server (a real owner turn's memory_forget {words}), then the recovery command's own
// backup, restore, review and activate (installation-recovery-command.ts) on the stopped data folder: the snapshot check runs in the backup,
// the restore preparation and the activation. The restore goes to a new folder so the shared server starts again on its own. Base 993d3cfd77: the backup is refused (an unknown object in messages.db).
it('C1-BACKUP-RESTORE after a words forget the owner can still back up and restore: the backup is made and the restored messages.db keeps the forgotten list', async () => {
  await startWithSwitch(true); for (const spare of ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).filter(entry => entry.name.startsWith('Door fixture ')).slice(0, 2)) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300); const bot = await make('Door fixture c1 backup', 'no-limits', 'memcoreseen'); // a fresh start, then room under the workspace bot cap (index.ts MAX_WORKSPACE_BOTS) that earlier rows' leftover fixture bots fill in the full file
  const scratch = mkdtempSync(join(tmpdir(), 'memcore-door-backup-'));
  try {
    await run(bot, [], undefined, 'The amber pulleys are mine.');
    writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['amber pulleys'] } }]));
    expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status).toBe(202);
    const chatForgotten = async () => await lineRecorded(bot, 'The amber pulleys are mine.') && !JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body).includes('[forgotten]');
    for (const until = Date.now() + 30000; !(await chatForgotten()) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
    const forgot = await chatForgotten();
    const forgetTables = (dir: string) => { const db = new DatabaseSync(join(dir, 'messages.db'), { readOnly: true }); try { return (db.prepare("SELECT name FROM transcript_index_state WHERE substr(name,1,?)=? OR substr(name,1,?)=? OR substr(name,1,11)='forget_ref:' ORDER BY name").all(FORGET_OWED_KEY.length, FORGET_OWED_KEY, FORGOTTEN_PHRASE_KEY.length, FORGOTTEN_PHRASE_KEY) as Array<{ name: string }>).map(row => row.name); } finally { db.close(); } };
    await fixture.stop();
    const made = forgetTables(fixture.info.dataDir);
    const { installationRecoveryCommand } = await import('./installation-recovery-command.ts');
    const outcome = async (args: string[]) => { try { return await installationRecoveryCommand(args); } catch (error) { return { ok: false, code: (error as { code?: string }).code ?? String((error as Error).message).slice(0, 200) }; } };
    const backup = await outcome(['backup', '--data-dir', fixture.info.dataDir, '--output', join(scratch, 'backup.zip')]);
    const restored = join(scratch, 'restored');
    const restore = backup.ok ? await outcome(['restore', '--data-dir', restored, '--target', 'new', '--archive', join(scratch, 'backup.zip'), '--sha256', String(backup.sha256)]) : { ok: false, code: 'no backup' };
    const review = restore.ok ? await outcome(['review', '--data-dir', restored]) : { ok: false, code: 'no restore' };
    const activate = review.ok ? await outcome(['activate', '--data-dir', restored, '--review-hash', String(review.reviewHash), '--acknowledge-notice', 'yes']) : { ok: false, code: 'no review' };
    const status = (step: Record<string, unknown>) => step.ok === true ? 'ok' : step.code;
    // the Forget rows the forget made (its phrase on the list and its forget_ref record, ADDENDUM 4 item 5) are the rows the restored messages.db keeps
    expect({ forgot, listed: made.some(name => name.startsWith(FORGOTTEN_PHRASE_KEY)), refs: made.some(name => name.startsWith('forget_ref:')), backup: status(backup), restore: status(restore), review: status(review), activate: status(activate), kept: restore.ok === true ? forgetTables(restored) : [] }, 'C1-BACKUP-RESTORE backup, restore and activation after the forget')
      .toEqual({ forgot: true, listed: true, refs: true, backup: 'ok', restore: 'ok', review: 'ok', activate: 'ok', kept: made });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    await startWithSwitch(true);
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);
it('W-START-PURGE-UNREADABLE a switch-on start whose damaged core file keeps a 1.0.24 purge owed that cannot be read stops before it serves, and the damaged file is kept where it is', async () => {
  { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
  let page = 0, size = 0;
  { const db = new DatabaseSync(corePath());
    try { db.exec('PRAGMA busy_timeout=20000'); db.exec('CREATE TABLE IF NOT EXISTS legacy_purge_owed(one INTEGER PRIMARY KEY CHECK(one=1),at INTEGER NOT NULL)');
      db.prepare('INSERT OR REPLACE INTO legacy_purge_owed(one,at) VALUES(1,?)').run(Date.now()); db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      size = Number((db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size);
      page = Number((db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='legacy_purge_owed'").get() as { rootpage: number }).rootpage); } finally { db.close(); } }
  const fd = openSync(corePath(), 'r+'); try { writeSync(fd, Buffer.from([0]), 0, 1, (page - 1) * size); } finally { closeSync(fd); }
  const asideBefore = setAside();
  const start = await startWithSwitch(true).then(() => 'started', (error: unknown) => {
    const log = restartLog(error);
    return log.includes('LATE_FORGET_UNREADABLE') ? 'LATE_FORGET_UNREADABLE' : 'other';
  });
  const aside = setAside() - asideBefore;
  // the server ends running for afterAll: a started one is stopped first, then the damaged file (a fixture) goes
  if (start === 'started') { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
  for (const name of ['', '-wal', '-shm']) rmSync(corePath() + name, { force: true });
  await startWithSwitch(true);
  expect({ broken: page > 1, start, aside }, 'W-START-PURGE-UNREADABLE the start').toEqual({ broken: true, start: 'LATE_FORGET_UNREADABLE', aside: 0 });
}, 300000);

}

/** Every copy of `words` in messages.db and its log, as the server left them: "messages.db page N" with its place in the file as the log's
 *  newest frames make it (":free" = on the freelist, ":leaf <table>" = a live table leaf, ":overflow" = any other page) or "messages.db-wal
 *  page N frame F", with the text around it (H117). The freelist and page kinds are read from the newest copy of each page (log over file). */
function rawCopies(words: string): string[] {
  const mdb = join(fixture.info.dataDir, 'messages.db');
  const main = existsSync(mdb) ? readFileSync(mdb) : Buffer.alloc(0), log = existsSync(`${mdb}-wal`) ? readFileSync(`${mdb}-wal`) : Buffer.alloc(0);
  const size = main.length >= 100 ? (main.readUInt16BE(16) === 1 ? 65536 : main.readUInt16BE(16)) : 4096, newest = new Map<number, Buffer>();
  for (let frame = 0; 32 + (frame + 1) * (24 + size) <= log.length; frame++) newest.set(log.readUInt32BE(32 + frame * (24 + size)), log.subarray(32 + frame * (24 + size) + 24, 32 + (frame + 1) * (24 + size)));
  const pageOf = (n: number) => newest.get(n) ?? main.subarray((n - 1) * size, n * size), free = new Set<number>();
  for (let trunk = pageOf(1).length >= 100 ? pageOf(1).readUInt32BE(32) : 0; trunk > 0 && pageOf(trunk).length >= 8 && !free.has(trunk);) {
    const page = pageOf(trunk); free.add(trunk);
    for (let k = 0; k < Math.min(page.readUInt32BE(4), size / 4 - 2); k++) free.add(page.readUInt32BE(8 + 4 * k));
    trunk = page.readUInt32BE(0);
  }
  const roots = (() => { const db = new DatabaseSync(mdb, { readOnly: true });
    try { return new Map((db.prepare("SELECT rootpage AS root, name FROM sqlite_schema WHERE rootpage > 0").all() as Array<{ root: number; name: string }>).map(row => [Number(row.root), row.name])); } finally { db.close(); } })();
  const place = (n: number) => free.has(n) ? ':free' : pageOf(n)[n === 1 ? 100 : 0] === 13 ? `:leaf${roots.has(n) ? ` ${roots.get(n)}` : ''}` : [2, 5, 10].includes(pageOf(n)[n === 1 ? 100 : 0]) ? ':tree' : ':overflow';
  const around = (file: Buffer, at: number) => file.subarray(Math.max(0, at - 100), at + 40).toString('latin1').replace(/[^\x20-\x7e]/g, '.');
  const found: string[] = [];
  for (const [name, file] of [['messages.db', main], ['messages.db-wal', log]] as const) for (let at = file.indexOf(words); at >= 0; at = file.indexOf(words, at + 1)) {
    const frame = Math.floor((at - 32) / (24 + size)), page = name === 'messages.db' ? Math.floor(at / size) + 1 : log.readUInt32BE(32 + frame * (24 + size));
    // a page of the file the log already holds a newer copy of is only stale bytes the next checkpoint overwrites: it is still a copy
    found.push(`${name} page ${page}${name === 'messages.db' ? `${place(page)}${newest.has(page) ? ' (newer in log)' : ''}` : ` frame ${frame}`}: ${around(file, at)}`);
  }
  return [...new Set(found.map(entry => entry.replace(/: .*$/, '')))].map(key => found.find(entry => entry.startsWith(`${key}:`))!);
}
/** The tables of messages.db (read on a second connection) whose rows still hold `words`, with the count: a live copy, not a freed page. */
function liveCopies(words: string): string[] {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try {
    const out: string[] = [];
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>) {
      const columns = (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(name) as Array<{ name: string }>).map(column => `"${column.name.replace(/"/g, '""')}"`);
      if (!columns.length) continue;
      try { const n = Number((db.prepare(`SELECT count(*) AS n FROM "${name.replace(/"/g, '""')}" WHERE instr(CAST((${columns.join(" || ' ' || ")}) AS TEXT), ?) > 0`).get(words) as { n: number }).n); if (n) out.push(`${name}:${n}`); } catch { /* a virtual table that cannot be read here */ }
    }
    return out;
  } finally { db.close(); }
}

// A safety copy may be the only remaining copy. The owner removes it, never Forget.
const rescueOwed = () => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return Boolean(db.prepare(`SELECT 1 FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id='' AND digest='rescue-copy'`).get()); }
  finally { db.close(); }
};
const retryForget = async () => (await api('POST', '/api/memory/action', { action: 'forget-retry' })).body.forget;
/** One statement on the core's own file, from outside the server (a second connection, as any other process would open it). */
function coreExec(sql: string) {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'memcore.db'));
  try { db.exec('PRAGMA busy_timeout=5000'); db.exec(sql); } finally { db.close(); }
}

// q1026-portmem: forgetkill + forgetfree rows (C3, H130, H117). Their own history: several restart the server, kill it or upgrade a
// fresh folder (upgradeFolder), so they do not share a server with the other histories.
if (group === 'Forget') {
// A log write can fail independently of the door's other database. No delete may commit without a durable restart obligation.
for (const by of ['phrase', 'id']) it(`C3-DEBT-${by} a Settings forget cannot remove a note before it records the owed scrub`, async () => {
  const act = (body: unknown) => api('POST', '/api/memory/action', body);
  const text = `The ${by} fixture keeps teal buckles.`;
  const kept = await act({ action: 'remember', actionId: `door-debt-${by}`, text });
  const noteId = kept.body.note?.noteId;
  expect(noteId).toBeTypeOf('string');
  const body = by === 'phrase' ? { action: 'notes-forget', phrase: text, idempotencyKey: `${Date.now()}-door-debt` } : { action: 'notes-forget', noteIds: [noteId] };
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { timeout: 5000 });
  try {
    db.exec(`CREATE TRIGGER deny_log BEFORE INSERT ON transcript_index_state WHEN ${isOwedLog('NEW')} BEGIN SELECT RAISE(ABORT,'fixture log unavailable'); END;`);
    const refused = await act(body);
    const notes = (await act({ action: 'notes-list', limit: 200 })).body.notes;
    expect({ status: refused.status, kept: notes.some((note: { text: string }) => note.text === text) }).toEqual({ status: 500, kept: true });
  } finally {
    db.exec('DROP TRIGGER IF EXISTS deny_log');
    db.close();
    await act(body);
  }
}, 120000);

it('C3-DEBT-rescue finishing a second log never retires the safety copy marker', async () => {
  const copy = join(fixture.info.dataDir, 'memcore.db.corrupt-fixture');
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  const forget = (phrase: string) => api('POST', '/api/memory/action', { action: 'notes-forget', phrase, idempotencyKey: `${Date.now()}-door-copy` });
  try {
    writeFileSync(copy, 'ivory pulleys');
    expect((await forget('ivory pulleys')).status).toBe(200);
    expect(rescueOwed()).toBe(true);
    // Observe the commit before the answer refreshes the marker. A restart can intervene there.
    db.exec(`PRAGMA busy_timeout=5000; CREATE TABLE retired(digest TEXT);
      CREATE TRIGGER retiring AFTER DELETE ON transcript_index_state WHEN ${isOwedLog('OLD')} BEGIN INSERT INTO retired VALUES(json_extract(substr(OLD.name,${FORGET_OWED_KEY.length + 1}),'$[1]')); END;`);
    const answer = await forget('ochre pulleys');
    expect({ status: answer.status, retired: db.prepare('SELECT digest FROM retired').all().map(row => row.digest) })
      .toEqual({ status: 200, retired: [''] });
  } finally {
    db.exec('DROP TRIGGER IF EXISTS retiring; DROP TABLE IF EXISTS retired');
    db.close();
    rmSync(copy, { force: true });
    await retryForget();
  }
}, 120000);

// Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 item 1, ADDENDUM 4 item 5 (MAIN-RULING :34511/:34571): the Forget's messages.db
// commit is the recorded line (the chat is not rewritten); committed before the epoch fails, it still owes its log.
it('C3-THROW a Forget whose messages.db record is committed before the epoch fails still owes its log, and the chat line is kept as said', async () => {
  const bot = await make('Door fixture epoch'), words = 'coral hinges', said = `Door turn ${++turn}. Keep ${words}.`;
  try {
    await run(bot, [], undefined, said);
    await api('POST', '/api/memory/action', { action: 'forget-retry' });
    expect(c3Owed()).toBe(0);
    coreExec("CREATE TRIGGER deny_epoch BEFORE INSERT ON note_epoch BEGIN SELECT RAISE(ABORT,'epoch unavailable'); END;");
    const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-epoch` });
    const chat = await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`);
    const line = chat.body.messages.find((item: { role: string }) => item.role === 'user');
    const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
    try {
      const owed = db.prepare(`SELECT bot_id, digest, units FROM ${forgetRows(db, FORGET_OWED)} ORDER BY bot_id`).all();
      expect({ failed: answer.status >= 400, changed: [line.text === said, await lineRecorded(bot, said)], owed })
        .toEqual({ failed: true, changed: [true, true], owed: [
          { bot_id: '', digest: '', units: 0 },
          { bot_id: '*', digest: 'phrase:' + phraseDigest(words).exact.digest, units: words.length },
        ] });
    } finally { db.close(); }
  } finally {
    coreExec('DROP TRIGGER IF EXISTS deny_epoch');
    await api('POST', '/api/memory/action', { action: 'forget-retry' });
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 120000);

// R1-settings: R1's safety-copy folder and marker, asked through Settings (memory/routes.ts reportForget on the action's answer); R1 itself
// asks through the tool route, whose owner result is read from /api/memory/status (MAIN q1026-portmem r4)
for (const row of ['R1', 'R1-settings', 'R2', 'R4', 'R3', 'R5', 'R6', 'tool-phrase', 'tool-id', 'settings-id', 'settings-phrase', 'lines'] as const) {
  it(`H130-${row} reports every remaining safety copy and leaves the cleanup owed until manual removal`, async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
    const data = fixture.info.dataDir, words = 'walnut lanterns';
    const bot = await make(`Door fixture rescue ${row}`, 'no-limits', 'memcoreseen');
    const [saved] = await run(bot, [save(`The fixture keeps ${words}.`, `door-rescue-${row}`)], undefined, `Keep ${words} in the loft.`);
    expect(saved?.status).toBe(200);
    const files: string[] = [], copies: string[] = [];
    const digest = () => files.map(path => existsSync(path) ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'missing');
    const folder = (day: number) => {
      const path = `${data}-rescue-2026-01-0${day}T00-00-00-000Z`;
      mkdirSync(path);
      copies.push(path);
      for (const name of ['messages.db', 'messages.db-wal', 'config.json']) {
        if (!existsSync(join(data, name))) continue;
        files.push(join(path, name));
        // read whole, then written: the server may cut its log back mid-copy, and copyFileSync then loops forever on a source shorter than
        // the size it read at its start (a 15-minute spin in H130-R4, q1026-portmem r3)
        writeFileSync(join(path, name), readFileSync(join(data, name)));
      }
      expect(files.some(file => readFileSync(file).includes(words))).toBe(true);
    };
    const marker = join(data, 'memory-rescue.json');
    const deniedListing = join(data, 'rescue-unlistable');
    try {
      if (row === 'R1' || row === 'R1-settings' || row === 'R3' || row === 'R4' || row === 'R5') {
        folder(2);
        writeFileSync(marker, JSON.stringify({ path: copies[0], attempt: 1, kept: readdirSync(copies[0]!), state: 'complete' }));
        if (row === 'R4' || row === 'R5') folder(1);
      }
      if (row !== 'R1' && row !== 'R1-settings' && row !== 'R3' && row !== 'R4' && row !== 'R6') {
        for (const name of ['memcore.db.corrupt-1740000000000', ...row === 'R5' ? ['memory-index.db.corrupt-1740000000000', ...[2, 3, 4].map(v => `messages.pre-memory-v${v}.db`)] : []]) {
          const file = join(data, name);
          writeFileSync(file, `Damaged copy holding ${words}`);
          copies.push(file);
          files.push(file);
        }
      }
      const before = digest();
      const phrase = { phrase: words, idempotencyKey: `${Date.now()}-door-${row}` }, ids = { noteIds: [saved!.result.noteId] };
      const request = row.endsWith('phrase') || row === 'R1-settings' ? phrase : row.endsWith('id') ? ids : { words: [words] };
      const send = async () => {
        if (row.startsWith('settings') || row === 'R1-settings' || row === 'lines') {
          const reply = await api('POST', '/api/memory/action', row === 'lines'
            ? { action: 'lines-forget', lines: [{ id: 'm-none', threadId: bot.threadId }] } : { action: 'notes-forget', ...request });
          return { status: reply.status, result: reply.body };
        }
        const [answer] = await run(bot, [{ route: FORGET, body: request }]);
        expect(await forgetEnded(bot)).toBe('open');
        if (row === 'tool-id') return answer!;
        // The surviving turn receives the same safety-copy report the owner sees.
        expect(answer).toMatchObject({ status: 200, result: { rescueCopies: expect.any(Array), pending: expect.arrayContaining(['rescue-copy']) } });
        const chat = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body);
        // ADDENDUM 2 item 1, ADDENDUM 4 item 5 (MAIN-RULING :34571): the owner's line is kept as said and its id is recorded for the engine filter
        expect([chat.includes(`Keep ${words} in the loft.`), chat.includes('[forgotten]'), await lineRecorded(bot, `Keep ${words} in the loft.`)]).toEqual([true, false, true]);
        const status = await api('GET', '/api/memory/status');
        return { status: status.status, result: status.body.forget };
      };
      if (row === 'R6') writeFileSync(deniedListing, '1');
      const first = await send();
      if (row === 'R6') rmSync(deniedListing);
      const reported = (answer: Call) => ({
        status: answer.status, pending: (answer.result?.pending ?? answer.result?.left ?? []).includes('rescue-copy'),
        places: (answer.result?.rescueCopies ?? []).map((copy: { place: string }) => placeOf(copy.place)).sort(),
        owed: rescueOwed(), kept: digest(),
      });
      const expected = { status: 200, pending: true, places: copies.map(placeOf).sort(), owed: true, kept: before };
      const live = reported(first);
      if (row === 'R5') {
        fixture.child.kill('SIGKILL');
        await startWithSwitch(true);
        const restarted = { kept: digest(), owed: rescueOwed(),
          places: ((await api('GET', '/api/memory/status')).body.forget.rescueCopies ?? []).map((copy: { place: string }) => placeOf(copy.place)).sort() };
        const reply = await api('POST', '/api/memory/action', { action: 'notes-forget', ...phrase });
        const again = reported({ status: reply.status, result: reply.body });
        expect({ live, restarted, again }, 'H130-R5').toEqual({ live: expected, restarted: { kept: before, owed: true, places: expected.places }, again: expected });
      } else if (row === 'R3') {
        rmSync(copies[0]!, { recursive: true });
        const after = await retryForget();
        expect({ live, owed: rescueOwed(), places: after.rescueCopies ?? [], chat: JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body).includes('in the loft.') }, 'H130-R3')
          .toEqual({ live: expected, owed: false, places: [], chat: true });
      } else {
        expect(live, `H130-${row}`).toEqual(expected);
      }
    } finally {
      if (row === 'R6') rmSync(deniedListing, { force: true });
      for (const path of copies) rmSync(path, { recursive: true, force: true });
      if (copies.some(path => path.startsWith(`${data}-rescue-`))) rmSync(marker, { force: true });
      await retryForget();
    }
  }, 180000);
}


it('H130-log a removed safety copy cannot finish a forget while the disk log is still busy', async () => {
  // An earlier forget owes its sessions and messages, also in a focused run. Try again pays those (no turn runs); the log it cannot.
  expect((await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'distant spindles', idempotencyKey: `${Date.now()}-earlier-spindles` })).status).toBe(200);
  const pending = ['legacy-copy'];
  const data = fixture.info.dataDir, copy = join(data, 'memcore.db.corrupt-1740000000000');
  const bot = await make('Door fixture log retry', 'no-limits', 'memcoreseen');
  await run(bot, [], undefined, 'Keep the marigold spools.');
  writeFileSync(copy, 'marigold spools');
  const reader = new DatabaseSync(join(data, 'messages.db'), { readOnly: true });
  const logOwed = () => {
    const db = new DatabaseSync(join(data, 'messages.db'), { readOnly: true });
    try { return Boolean(db.prepare(`SELECT 1 FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id='' AND digest=''`).get()); }
    finally { db.close(); }
  };
  try {
    reader.exec('BEGIN'); reader.prepare('SELECT count(*) FROM sqlite_schema').get();
    await run(bot, [{ route: FORGET, body: { words: ['marigold spools'] } }]);
    expect(await forgetEnded(bot)).toBe('open');
    expect(logOwed()).toBe(true);
    expect((await api('GET', '/api/memory/status')).body.forget.pending).toEqual(expect.arrayContaining(['engine-sessions', 'messages']));
    rmSync(copy);
    const busy = await retryForget();
    const status = (await api('GET', '/api/memory/status')).body.forget;
    const during = { log: logOwed(), rescue: rescueOwed(), retry: busy.pending, status: status.pending, bots: busy.bots };
    expect(during, 'H130-log with the reader open').toEqual({
      log: true, rescue: false, retry: ['disk-log', ...pending], status: ['disk-log', ...pending], bots: [],
    });
    reader.exec('ROLLBACK');
    expect(await retryForget(), 'H130-log Retry after releasing the reader').toMatchObject({
      pending: expect.arrayContaining(pending), finished: false,
    });
    await expect.poll(async () => {
      const after = (await api('GET', '/api/memory/status')).body.forget;
      return { log: logOwed(), left: after.pending, finished: after.finished };
    }, { timeout: 60000, message: 'H130-log after releasing the reader' })
      .toEqual({ log: false, left: pending, finished: false });
    await fixture.stop();
    await startWithSwitch(true);
    expect((await api('GET', '/api/memory/status')).body.forget).toMatchObject({ pending: [], finished: true });
  } finally {
    reader.close();
    rmSync(copy, { force: true });
    await retryForget();
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 120000);

it('H130-log-self a bot\'s Forget by words whose log a reader held is finished by itself once the reader lets go', async () => {
  const bot = await make('Door fixture log self', 'no-limits', 'memcoreseen');
  await run(bot, [], undefined, 'Keep the walnut bobbins.');
  const reader = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }), pid = fixture.child.pid;
  const pending = async () => (await api('GET', '/api/memory/status')).body.forget.pending ?? [];
  try {
    reader.exec('BEGIN'); reader.prepare('SELECT count(*) FROM messages').get();
    const [answer] = await run(bot, [{ route: FORGET, body: { words: ['walnut bobbins'] } }]);
    expect({ status: answer?.status, left: answer?.result?.left?.includes('disk-log') }).toEqual({ status: 200, left: true });
    await forgetEnded(bot);
    expect(await pending()).toContain('disk-log');
  } finally { reader.close(); }
  await expect.poll(pending, { timeout: 60000, message: 'no start, no other Forget, no Try again' }).not.toContain('disk-log');
  expect(fixture.child.pid).toBe(pid);
  await api('DELETE', `/api/bots/${bot.id}`);
}, 120000);

// H117 (MAIN-RULING n4:24631 PROVE THE GUESS; owners: this row + the cure = q1026-forgetkill, the design page = q1026-forgetfree, rulings =
// MAIN; OPEN NO-OWNER none). Invariant: once a words forget has answered, no free page of messages.db holds the words (nothing owes
// them). messages.db runs secure_delete=FAST (database.ts); a patch that keeps the row's words (the turn stamping the owner's line,
// message-db.ts updateMessage dropsWords) frees the old overflow pages at FAST, words still on them, with nothing owed. Entry: the shipped
// route of a started server (POST /api/bots/:id/messages, a real turn patches the line), the shipped Settings forget (POST /api/memory/action
// notes-forget -> memory/settings.ts -> forget-one.ts), the raw bytes read after its 200 and again after a clean start on the same folder.
// The line is long (overflow pages) and the phrase is longer than "[forgotten]", so the forget's shorter rewrite cannot take back every page.
it('C1-FREE-PAGES a Settings forget of words in a long owner line its turn already patched leaves no copy of the words on a free page of messages.db after the answer, and no copy at all after the next start', async () => {
  const spare = ((await api('GET', '/api/bots')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture c1 free');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture c1 free');
  const words = 'vermilion sprockets';
  try {
    const said = `Door turn ${++turn}. ${`The ${words} are mine and `.repeat(1500)}that is all.`;
    await run(bot, [], undefined, said);
    const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-c1-free` })).status;
    const answered = rawCopies(words), live = liveCopies(words);
    await startWithSwitch(true);
    // ADDENDUM 2 item 1: the start keeps the owner's line (its cells and overflow pages); no other byte of messages.db or its log holds the words
    const started = copiesBesideKeptChat(words), recorded = await lineRecorded(bot, said);
    const chat = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body);
    // the class H117 names: a copy on a page of the freelist, which nothing owes and no reader of the file can tell from a live one. After
    // the answer the old store's live copy is still owed (the start removes it, legacy-v14.ts), so only free pages count there; after the
    // start no byte may hold the words at all, so a page taken back with old bytes left in it (a cure that only hands pages back) is red too
    const free = (found: string[]) => found.filter(entry => / page \d+:free/.test(entry));
    expect({ unsettled, forgot, freeAnswered: free(answered), started, recorded, chat: [chat.includes(said), chat.includes('[forgotten]')] },
      `C1-FREE-PAGES live rows after the answer ${JSON.stringify(live)}; every copy after the answer ${JSON.stringify(answered.slice(0, 6))}; after the start ${JSON.stringify(started.slice(0, 6))}`)
      .toEqual({ unsettled: 0, forgot: 200, freeAnswered: [], started: [], recorded: true, chat: [true, false] });
  } finally { await api('DELETE', `/api/bots/${bot.id}`); }
}, 300000);

// H117 C2 + C3 (DESIGN-FORGETFREE-1026 rev 7 section 4, MAIN-RULING n4:25136 items 1 and 3; owners: these rows + the cure = q1026-forgetkill,
// the design page = q1026-forgetfree, rulings = MAIN; OPEN NO-OWNER none). FILES ALREADY IN THE FIELD: 1.0.22 to 1.0.25 patched chat rows at
// secure_delete=FAST (database.ts), which left the owner's words on free pages, in gaps of live pages and in overflow tails, with nothing owed.
// The fixture stops the server and writes the folder as such a build did: the owner's long line, said in a real turn, is patched at FAST with
// its words kept (a field added, the line grown), exactly the statements the old updateMessage ran (MESSAGE_PATCH_SQL rewrites text and json).
// C2: a folder that owes no VACUUM (first made on 1.0.26, the marker row) keeps only free pages to clear; C3: an upgraded folder (no marker)
// also has gaps and tails, which only the one VACUUM clears. Entry: a real start on the folder, then the shipped Settings forget (POST
// /api/memory/action notes-forget -> memory/settings.ts -> forget-one.ts), raw bytes read after its 200. Base 804cb468cd: the copies stay.
// Keep the same gigabyte of chat rows across restart cases instead of rewriting it before every kill.
function fillChats(mb: number) {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  try {
    const rows = Number(db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id='fixture-filler'").get()?.n);
    if (rows === mb) return;
    db.exec("BEGIN; DELETE FROM messages WHERE thread_id='fixture-filler'");
    const add = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('fixture-filler',?,0,'system','note',NULL,json_object('pad',hex(randomblob(524288))))");
    for (let n = 0; n < mb; n++) add.run(`filler-${n}`);
    db.exec('COMMIT; PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
}
const oldWriterPatch = (words: string, upgraded: boolean) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'));
  try {
    db.exec('PRAGMA secure_delete=FAST');
    const id = (db.prepare('SELECT id FROM messages WHERE instr(text, ?) > 0 LIMIT 1').get(words) as { id: string }).id;
    for (let step = 1; step <= 12; step++) db.prepare("UPDATE messages SET json=json_set(json, '$.dispatchedIn', ?), text=text || ? WHERE id=?").run(`turn-${step}`, ` ${words} and`.repeat(step * 40), id);
    // then a row rewrite of 1.0.25 at FAST outside the chat patch (SITES.md: a json rewrite that drops a field, e.g. records.ts json_set) makes the
    // row shorter: the old overflow pages, the words on them, go to the free list beyond what the shorter row takes back
    db.prepare("UPDATE messages SET json=json_set(json, '$.fixtureAside', ?) WHERE id=?").run('x'.repeat(400_000), id);
    db.prepare("UPDATE messages SET json=json_remove(json, '$.fixtureAside') WHERE id=?").run(id);
    if (upgraded) db.exec(DROP_VACUUM_MARK);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
  // an upgraded folder also has bytes no row owns INSIDE live pages (DESIGN-FORGETFREE-1026 rows 2-3: a gap, an overflow tail), which a
  // hand-back does not reach. Which writes leave one depends on the page layout, so the fixture writes that state byte for byte: the words
  // in the middle of the unallocated gap of the messages table's right-most leaf page (log folded, server stopped)
  if (!upgraded) return;
  const file = join(fixture.info.dataDir, 'messages.db'), main = readFileSync(file), size = main.readUInt16BE(16) === 1 ? 65536 : main.readUInt16BE(16);
  const reader = new DatabaseSync(file, { readOnly: true });
  let page = Number((reader.prepare("SELECT rootpage FROM sqlite_schema WHERE type='table' AND name='messages'").get() as { rootpage: number }).rootpage);
  reader.close();
  const at = (n: number) => (n - 1) * size + (n === 1 ? 100 : 0);
  while (main[at(page)] === 0x05) page = main.readUInt32BE(at(page) + 8);
  const head = at(page), cells = main.readUInt16BE(head + 3), start = (n => n === 0 ? 65536 : n)(main.readUInt16BE(head + 5));
  const from = head + 8 + 2 * cells, to = (page - 1) * size + start, bytes = Buffer.from(` ${words} `);
  if (main[head] === 0x0d && to - from > bytes.length + 64) {
    const fd = openSync(file, 'r+');
    try { writeSync(fd, bytes, 0, bytes.length, from + Math.floor((to - from - bytes.length) / 2)); }
    finally { closeSync(fd); }
  }
};
const deadCopies = (words: string) => {
  const file = join(fixture.info.dataDir, 'messages.db'), places = sqlitePagePlaces(existsSync(file) ? readFileSync(file) : Buffer.alloc(0));
  return places.find(words).filter(copy => !ownedByRow(copy));
};
// ADDENDUM 2 item 1 (H264 pass bar) for the C3 rows: the owner's line is in the chat as said, read through the chat route: exactly one owner
// line equal to it (a cut or partly rewritten line, or an answer echoing the words, is not it) and no "[forgotten]" anywhere in the page
const chatKeeps = async (bot: Bot, said: string) => {
  const body = (await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body, lines = (body.messages ?? []) as Array<{ role: string; text?: string }>;
  return [lines.filter(line => line.role === 'user' && line.text === said).length === 1, JSON.stringify(body).includes('[forgotten]')];
};
for (const row of [{ name: 'C2-HANDBACK', upgraded: false, words: 'cobalt ratchets', only: (copy: string) => /:free/.test(copy) }, { name: 'C3-VACUUM', upgraded: true, words: 'umber flanges', only: () => true }]) {
  it(`${row.name} a Settings forget over a folder an older build patched at FAST leaves no copy of the words ${row.upgraded ? 'in any byte of messages.db no row owns (an upgraded folder: the one VACUUM)' : 'on a free page of messages.db (a 1.0.26 folder: free pages handed back)'}`, async () => {
    await upgradeFolder();
    const bot = await make(`Door fixture ${row.name}`), said = `Door turn ${++turn}. ${`The ${row.words} are mine and `.repeat(1500)}that is all.`;
    try {
      await run(bot, [], undefined, said);
      { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
      oldWriterPatch(row.words, row.upgraded);
      const planted = deadCopies(row.words).filter(row.only).length, gaps = deadCopies(row.words).filter(copy => !/:free/.test(copy)).length;
      await startWithSwitch(true);
      const markBefore = (() => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { return db.prepare('SELECT done, cursor FROM transcript_index_state WHERE name=?').get(FORGET_VACUUM) ?? null; } finally { db.close(); } })();
      const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: row.words, idempotencyKey: `${Date.now()}-door-${row.name}` }), forgot = answer.status;
      const left = [...deadCopies(row.words).filter(row.only), ...unrecordedLines(row.words)], recorded = await wordsRecorded(bot, row.words);
      const mark = (() => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { return db.prepare('SELECT done, cursor FROM transcript_index_state WHERE name=?').get(FORGET_VACUUM) ?? null; } finally { db.close(); } })();
      const chat = await chatKeeps(bot, said);
      // ADDENDUM 2 item 1: the owner's line is kept as said and recorded for the engine filter; the copies no row owns still go
      expect({ planted: planted > 0, gaps: !row.upgraded || gaps > 0, forgot, left, recorded, chat }, `${row.name} copies no row owns after the answer ${JSON.stringify(left.slice(0, 6))}; answer ${JSON.stringify(answer.body).slice(0, 300)}; vacuum mark before ${JSON.stringify(markBefore)} after ${JSON.stringify(mark)}; DIAG ${(() => { const f = readFileSync(join(fixture.info.dataDir, 'messages.db')), places = sqlitePagePlaces(f), out: string[] = []; for (let at = f.indexOf(row.words); at >= 0; at = f.indexOf(row.words, at + 1)) { const pl = places.place(Math.floor(at / places.size) + 1, at % places.size); if (!ownedByRow(pl)) out.push(`${pl}@${at % places.size} [${f.subarray(Math.max(0, at - 60), at + 60).toString('latin1').replace(/[^\x20-\x7e]/g, '.')}]`); } return out.slice(0, 4).join(' || '); })()}`)
        .toEqual({ planted: true, gaps: true, forgot: 200, left: [], recorded: true, chat: [true, false] });
    } finally { await api('DELETE', `/api/bots/${bot.id}`); }
  }, 300000);
}

it('C3-DISK an upgrade short of space keeps its log until retry, then skips the rewrite on the next forget', async () => {
  await upgradeFolder();
  const file = join(fixture.info.dataDir, 'messages.db'), floor = join(fixture.info.dataDir, 'disk-floor');
  const forget = (phrase: string) => api('POST', '/api/memory/action', { action: 'notes-forget', phrase, idempotencyKey: `${Date.now()}-door-disk` });
  const marker = () => {
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare("SELECT 1 FROM sqlite_schema WHERE name='transcript_index_state'").get() && db.prepare('SELECT cursor AS at FROM transcript_index_state WHERE name=?').get(FORGET_VACUUM)?.at; }
    finally { db.close(); }
  };
  await api('POST', '/api/memory/action', { action: 'remember', actionId: 'door-disk', text: 'Keep pearl rollers.' });
  const db = new DatabaseSync(file);
  try { db.exec(`PRAGMA busy_timeout=5000; ${DROP_VACUUM_MARK}`); } finally { db.close(); }
  writeFileSync(floor, '1');
  try {
    const short = await forget('pearl rollers');
    expect({ status: short.status, stored: short.body.stored, pending: short.body.pending?.includes('disk-log'), owed: c3Owed(), marked: !!marker() })
      .toEqual({ status: 200, stored: false, pending: true, owed: 1, marked: false });
  } finally { rmSync(floor, { force: true }); }
  await retryForget();
  await expect.poll(c3Owed, { timeout: 60000 }).toBe(0);
  const completed = marker();
  expect(completed).toBeTruthy();
  writeFileSync(floor, '1');
  try {
    const next = await forget('other rollers');
    expect({ status: next.status, pending: next.body.pending?.includes('disk-log') ?? false, owed: c3Owed(), marker: marker() })
      .toEqual({ status: 200, pending: false, owed: 0, marker: completed });
  } finally { rmSync(floor, { force: true }); }
}, 120000);

// An upgraded folder's one rewrite is refused while the start's own check of earlier memory is unfinished. Each row has the words in bytes no
// row owns, the Forget answers that it is still owed, and then nobody does anything more: no start, no other Forget, no Try again. Once the
// check has ended the rewrite must come by itself (after the start that found it owed, after the Forget itself, and not under a live turn).
// C3-WAIT-WORDS is a bot's Forget by words. C3-WAIT-QUIT: once Quit has begun nothing is asked or rewritten any more; the next start does it.
// The same when the disk had no room; what else refuses it is FORGET-REWRITE-RULES (memory-reclaim-disk-honesty.test.ts).
// C3-WAIT-BACKUP, -PREPARED, -RESTORE: it is not rewritten while a backup runs, while a restart is prepared (a desktop restore), or from the
// first step of a restore's close of the writers; after the first two it is asked for again. C3-WAIT-OTHER: another Forget did the rewrite
// first, and Settings no longer says the log is owed.
for (const row of [{ name: 'C3-WAIT-START', words: 'russet anvils', restart: true, turn: false }, { name: 'C3-WAIT-LIVE', words: 'maroon anvils', restart: false, turn: false }, { name: 'C3-WAIT-TURN', words: 'copper anvils', restart: false, turn: true }, { name: 'C3-WAIT-DISK', words: 'bronze anvils', restart: false, turn: false, disk: true }, { name: 'C3-WAIT-WORDS', words: 'indigo anvils', restart: false, turn: false, tool: true }, { name: 'C3-WAIT-QUIT', words: 'violet anvils', restart: false, turn: false, quit: true },
  { name: 'C3-WAIT-BACKUP', words: 'crimson anvils', restart: false, turn: false, disk: true, held: 'backup' }, { name: 'C3-WAIT-PREPARED', words: 'saffron anvils', restart: false, turn: false, disk: true, held: 'prepared' },
  { name: 'C3-WAIT-RESTORE', words: 'olive anvils', restart: false, turn: false, disk: true, held: 'restore' }, { name: 'C3-WAIT-OTHER', words: 'teal anvils', restart: false, turn: true, disk: true, other: true }]) {
  it(`${row.name} an owed Forget refused while ${row.disk ? 'the disk is short' : 'earlier memory is still being checked'} is finished by itself once ${row.disk ? 'there is room' : 'the check ends'}`, async () => {
    await upgradeFolder();
    const at = (name: string) => join(fixture.info.dataDir, name), hold = row.disk ? 'disk-floor' : 'integrity-hold', gate = `door-hold-${Date.now()}`;
    const asks = () => existsSync(at('owed-asks')) ? readFileSync(at('owed-asks'), 'utf8').split('\n').length - 1 : 0;
    const read = (sql: string, ...values: string[]) => { const db = new DatabaseSync(at('messages.db'), { readOnly: true, timeout: 15000 }); try { return db.prepare(sql).get(...values); } finally { db.close(); } };
    const rewritten = () => !!read('SELECT 1 AS x FROM transcript_index_state WHERE name=?', FORGET_VACUUM);
    const checking = () => !!read('SELECT 1 AS x FROM upgrade_integrity_pass WHERE finished_at IS NULL');
    const kill = async () => { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; };
    const bot = await make(`Door fixture ${row.name}`), other = await make(`Door fixture ${row.name} other`);
    await run(bot, [], undefined, `Door turn ${++turn}. ${`The ${row.words} stand here and `.repeat(1500)}that is all.`);
    await kill();
    oldWriterPatch(row.words, true);
    if (!row.disk) { const db = new DatabaseSync(at('messages.db')); try { ensureIntegrityPassTable(db as never); db.exec("INSERT INTO upgrade_integrity_pass(id,phase,cursor,done,total,started_at) VALUES(1,'output-index',NULL,0,1000,1) ON CONFLICT(id) DO UPDATE SET phase='output-index',cursor=NULL,done=0,finished_at=NULL,result=NULL"); } finally { db.close(); } }
    // (the disk is short only once the server runs: a short disk at the start is a read-only start)
    if (!row.disk) writeFileSync(at(hold), '1');
    await startWithSwitch(true);
    if (row.held === 'restore') {
      // Open the reader on the process that will install the backup, before simulating a short disk.
      await expect.poll(async () => (await api('POST', '/api/memory/action', { action: 'list', query: row.words })).body.searchMode,
        { timeout: 30000 }).toBe('indexed');
    }
    writeFileSync(at(hold), '1');
    try {
      let forgot: { status?: number; body: { pending?: string[] } };
      if (row.tool) {
        // (a bot made after the start: C3-TOOL; its own direct turn is kept, so the engine reads the tool's answer: H130-tool-phrase)
        const asker = await make(`Door fixture ${row.name} asker`, 'no-limits', 'memcoreseen');
        await run(asker, [], undefined, 'Nothing to keep here.');
        const [answer] = await run(asker, [{ route: FORGET, body: { words: [row.words] } }]);
        await forgetEnded(asker);
        forgot = { status: answer?.status, body: { pending: answer?.result?.left } }; // (a Forget by words names what is unfinished in `left`)
      } else forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: row.words, idempotencyKey: `${Date.now()}-door-wait` });
      expect({ status: forgot.status, pending: forgot.body.pending?.includes('disk-log'), owed: c3Owed() > 0, rewritten: rewritten(), checking: row.disk ? true : checking() }).toEqual({ status: 200, pending: true, owed: true, rewritten: false, checking: true });
      if (row.restart) {
        await kill(); rmSync(at('owed-asks'), { force: true });
        await startWithSwitch(true);
        // the start has asked once and was refused: the words are still there
        await expect.poll(asks, { timeout: 60000 }).toBeGreaterThan(0);
      }
      expect({ owed: c3Owed() > 0, rewritten: rewritten(), words: deadCopies(row.words).length > 0 }).toEqual({ owed: true, rewritten: false, words: true });
      const pid = fixture.child.pid;
      if (row.turn) {
        writeFileSync(at('memcore-door-plan.json'), JSON.stringify([{ say: 'Held while the rewrite is owed.' }, { hold: gate }]));
        expect((await api('POST', `/api/bots/${other.id}/messages`, { threadId: other.threadId, text: `Door turn ${++turn}.` })).status).toBe(202);
        await expect.poll(() => chatRowsHolding('Held while the rewrite is owed.'), { timeout: 60000 }).toBeGreaterThan(0);
      }
      if (row.quit) { const before = asks(); writeFileSync(at('quit-begun'), '1'); await expect.poll(asks, { timeout: 30000 }).toBeGreaterThan(before); }
      let end = async () => {};
      if (row.held === 'backup') {
        writeFileSync(at('backup-held'), '1');
        const control = `${fixture.info.dataDir}-backup-control`; mkdirSync(control, { recursive: true });
        writeFileSync(join(control, 'backup-status.json'), JSON.stringify({ setup: { on: true, folder: `${fixture.info.dataDir}-backups`, recipient: 'age1fixture', keyFile: `${fixture.info.dataDir}-backup-key` } }));
        expect((await api('POST', '/api/backup/run', { reason: 'manual' })).status).toBe(202);
        expect((await api('GET', '/api/backup/status')).body.running).toBeTruthy();
        end = async () => { expect((await api('POST', '/api/backup/stop')).body.stopped).toBe(true); };
      }
      if (row.held === 'prepared') {
        const token = randomUUID();
        await expect.poll(async () => (await api('POST', '/api/backup-restart', { action: 'prepare', token })).status, { timeout: 60000 }).toBe(200);
        end = async () => { expect((await api('POST', '/api/backup-restart', { action: 'cancel', token })).body.released).toBe(true); };
      }
      if (row.held === 'restore') {
        const archive = join(fixture.info.dataDir, 'restore-archives', 'arc1'); mkdirSync(archive, { recursive: true });
        const db = new DatabaseSync(at('messages.db')); try { db.exec(`VACUUM INTO '${join(archive, 'messages.db').replaceAll("'", "''")}'`); } finally { db.close(); }
        writeFileSync(at('close-held'), '1');
        const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)), restoring = api('POST', '/api/restore-job/start', { archiveId: 'arc1' });
        await expect.poll(() => existsSync(at('close-begun')), { timeout: 30000 }).toBe(true);
        end = async () => {
          rmSync(at('close-held'));
          const answer = await restoring;
          expect({ status: answer.status, body: answer.body }).toEqual({ status: 200, body: { ok: true, restarting: true } });
          await gone;
          const readers = JSON.parse(readFileSync(at('readers-at-install'), 'utf8'));
          expect(readers.seen).toBeGreaterThan(0);
          expect(readers.open).toBe(0);
          expect(readers.reopened).toBe(false);
        };
      }
      rmSync(at(hold), { force: true });
      if (row.held) {
        const before = asks();
        await expect.poll(() => rewritten() || asks() > before + 2, { timeout: 30000, message: 'the owed rewrite is asked for again' }).toBe(true);
        expect(rewritten(), `the rewrite ran beside ${row.held}`).toBe(false);
        await end();
        // (the server has ended to open the restored folder; what that folder owes is its next start's. That start is here, so this row's bots can be deleted)
        if (row.held === 'restore') { await startWithSwitch(true); return; }
      }
      if (row.other) {
        // (the owner's own direct turn is kept by a Settings Forget and holds the timer back, so this Forget is the one that rewrites)
        const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'nothing kept under this', idempotencyKey: `${Date.now()}-door-wait-other` });
        expect({ status: answer.status, pending: answer.body.pending?.includes('disk-log') ?? false, rewritten: rewritten(), owed: c3Owed() > 0 }).toEqual({ status: 200, pending: false, rewritten: true, owed: true });
      }
      if (row.quit) {
        await expect.poll(checking, { timeout: 60000 }).toBe(false);
        // (a timer set before Quit may still ask once and is answered no; the timer asks every second)
        const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
        await wait(2500);
        const asked = asks();
        await wait(3500);
        expect({ asked: asks() - asked, rewritten: rewritten() }, 'nothing is asked or rewritten once Quit has begun').toEqual({ asked: 0, rewritten: false });
        rmSync(at('quit-begun')); await kill(); await startWithSwitch(true);
      }
      if (row.turn && row.other) {
        // a reader keeps the log busy past the timer's first try: the log alone is asked for again until the reader lets go
        const reader = new DatabaseSync(at('messages.db'), { readOnly: true });
        try {
          reader.exec('BEGIN'); reader.prepare('SELECT count(*) AS n FROM messages').get();
          writeFileSync(at(gate), '');
          await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === other.id)?.busy === true, { timeout: 60000 }).toBe(false);
          const before = asks();
          await expect.poll(() => asks() > before + 2, { timeout: 60000, message: 'the log is asked for again while a reader holds it' }).toBe(true);
          expect(c3Owed()).toBeGreaterThan(0);
        } finally { reader.exec('ROLLBACK'); reader.close(); }
      }
      else if (row.turn) {
        await expect.poll(checking, { timeout: 60000 }).toBe(false);
        const before = asks();
        await expect.poll(() => rewritten() || asks() > before + 2, { timeout: 30000, message: 'the owed rewrite is asked for again' }).toBe(true);
        expect(rewritten(), 'the rewrite ran under a live turn').toBe(false);
        writeFileSync(at(gate), '');
      }
      await expect.poll(c3Owed, { timeout: 90000, interval: 500, message: 'the owed Forget is finished with no other start' }).toBe(0);
      expect({ rewritten: rewritten(), words: deadCopies(row.words), samePid: fixture.child.pid === pid }).toEqual({ rewritten: true, words: [], samePid: !row.quit });
      expect((await api('GET', '/api/memory/status')).body.forget?.pending ?? [], 'Settings no longer says the log is owed').not.toContain('disk-log');
    } finally { for (const name of ['quit-begun', 'backup-held', 'close-held']) rmSync(at(name), { force: true }); writeFileSync(at(gate), ''); rmSync(at(hold), { force: true }); }
  }, 300000);
}

// FORGETLOGBUSY-1027: a crash late in a Forget leaves only its log row. The next start gives the log one second; with a reader in it (the start's
// own index or memory work, here the test's) the row stays, and then it must go by itself: no other start, no other Forget, no Try again.
it('C3-LOG-BUSY a start that found the log busy finishes the owed clean-up by itself once the reader lets go', async () => {
  await upgradeFolder();
  const file = join(fixture.info.dataDir, 'messages.db'), child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone;
  { const db = new DatabaseSync(file); try { expect(db.prepare('SELECT 1 AS x FROM transcript_index_state WHERE name=?').get(FORGET_VACUUM), 'SETUP no rewrite is owed').toBeTruthy(); db.prepare(`INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES('${FORGET_OWED_KEY}'||json_array('',''),0,0,0)`).run(); } finally { db.close(); } }
  const writer = new DatabaseSync(file), reader = new DatabaseSync(file, { readOnly: true });
  try {
    writer.exec('PRAGMA user_version=' + (writer.prepare('PRAGMA user_version').get() as { user_version: number }).user_version); // (one frame, so the reader's place is in the log)
    reader.exec('BEGIN'); reader.prepare('SELECT count(*) AS n FROM messages').get();
    await startWithSwitch(true);
    const pid = fixture.child.pid;
    await new Promise(resolve => setTimeout(resolve, 3000));
    expect(c3Owed(), 'SETUP the start left the log row').toBe(1);
    reader.exec('ROLLBACK');
    // (the log's copy also waits for the server's own disk allowance, which comes back each minute)
    await expect.poll(c3Owed, { timeout: 90000, interval: 500, message: 'the owed log is finished with no other start' }).toBe(0);
    expect(fixture.child.pid).toBe(pid);
  } finally { reader.close(); writer.close(); }
}, 300000);

// The timer's rewrite is only the rewrite: a bot's Forget of a phrase whose notebook could not be replaced keeps its call rows for the next
// start, and that start's pass (which knows no reach and no cut) is not run in the middle of a session. The matching note of a guest, which the
// Forget never reached, and a matching note saved after it are both still there once the rewrite is done.
it('C3-WAIT-REACH the rewrite asked for again deletes nothing: a matching guest note and a newer matching note stay, and the unfinished notebook stays owed', async () => {
  await upgradeFolder();
  const at = (name: string) => join(fixture.info.dataDir, name), words = 'pewter anvils', gate = `door-reach-${Date.now()}`;
  const read = (sql: string, ...values: string[]) => { const db = new DatabaseSync(at('messages.db'), { readOnly: true, timeout: 15000 }); try { return db.prepare(sql).get(...values); } finally { db.close(); } };
  const phraseRows = () => { const db = new DatabaseSync(at('messages.db'), { readOnly: true, timeout: 15000 }); try { return Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE digest LIKE 'phrase:%'`).get() as { n: number }).n); } finally { db.close(); } };
  const bot = await make('Door fixture C3-WAIT-REACH', 'no-limits', 'memcoreseen'), home = at(join('workspaces', bot.id));
  const texts = () => { const db = new DatabaseSync(at('memcore.db'), { readOnly: true, timeout: 15000 }); try { return db.prepare('SELECT place, text FROM notes WHERE bot=? ORDER BY seq').all(bot.id).map(note => `${String(note.place).split(':')[0]}: ${note.text}`); } finally { db.close(); } };
  const [saved] = await run(bot, [save(`The fixture keeps ${words}.`, 'door-reach-own')]);
  expect(saved?.status).toBe(200);
  writeFileSync(join(home, 'MEMORY.md'), `# Notes\n\n- The notebook keeps ${words}.\n`);
  { const core = new DatabaseSync(at('memcore.db'), { timeout: 15000 }); try { saveNote(core as never, { bot: bot.id, place: `guest:${bot.id}:fixture-guest`, text: `A guest said ${words}.`, at: Date.now(), pinned: false }); } finally { core.close(); } }
  { const db = new DatabaseSync(at('messages.db')); try { db.exec(`PRAGMA busy_timeout=5000; ${DROP_VACUUM_MARK}`); } finally { db.close(); } }
  writeFileSync(at('disk-floor'), '1'); writeFileSync(at(gate), '1');
  // The write is possible again before the turn ends, so its own sweep does not hold the bot.
  const before = results().length, end = `${gate}-end`;
  const readonly = at('c3-notebook-readonly');
  try {
    const asked = run(bot, [{ beforeTools: gate }, { route: FORGET, body: { phrase: words, idempotencyKey: `${Date.now()}-door-reach` } }, { hold: end }] as never);
    await expect.poll(() => existsSync(at(`${gate}.waiting`)), { timeout: 60000 }).toBe(true);
    writeFileSync(readonly, '1'); rmSync(at(gate));
    await expect.poll(() => results().length, { timeout: 60000 }).toBeGreaterThan(before);
    const answer = results()[before]?.calls[0], notebook = readFileSync(join(home, 'MEMORY.md'), 'utf8').includes(words);
    rmSync(readonly); writeFileSync(at(end), ''); await asked;
    expect({ status: answer?.status, pending: ['notebook', 'disk-log'].map(part => answer?.result?.pending?.includes(part) ?? false), notes: texts(), owed: phraseRows(), notebook })
      .toEqual({ status: 200, pending: [true, true], notes: [`guest: A guest said ${words}.`], owed: 1, notebook: true });
    const [again] = await run(bot, [save(`The fixture has new ${words}.`, 'door-reach-new')]);
    const kept = [`guest: A guest said ${words}.`, `direct: The fixture has new ${words}.`];
    expect({ status: again?.status, notes: texts() }).toEqual({ status: 200, notes: kept });
    rmSync(at('disk-floor'));
    await expect.poll(() => !!read('SELECT 1 AS x FROM transcript_index_state WHERE name=?', FORGET_VACUUM), { timeout: 90000, message: 'the owed rewrite is done' }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 4000)); // (what follows the rewrite has run: the timer asks every second)
    expect({ notes: texts(), owed: phraseRows() }, 'after the rewrite').toEqual({ notes: kept, owed: 1 });
    await startWithSwitch(true);
    expect({ owed: c3Owed(), notebook: readFileSync(join(home, 'MEMORY.md'), 'utf8').includes(words) }, 'the next start finishes the notebook').toEqual({ owed: 0, notebook: false });
  } finally { rmSync(at('disk-floor'), { force: true }); rmSync(at(gate), { force: true }); rmSync(readonly, { force: true }); writeFileSync(at(end), ''); }
}, 300000);

// A Forget by id has no Stop, so nothing says it runs. One that arrives while the timer's rewrite runs deletes after that rewrite: the timer asks
// for the log once more before it lets the row go.
it('C3-WAIT-BYID a Forget by id sent during the rewrite is followed by one more look at the log before the row goes', async () => {
  await upgradeFolder();
  const at = (name: string) => join(fixture.info.dataDir, name), act = (body: unknown) => api('POST', '/api/memory/action', body);
  const kept = await act({ action: 'remember', actionId: 'door-wait-byid', text: 'Keep cherry anvils.' });
  { const db = new DatabaseSync(at('messages.db')); try { db.exec(`PRAGMA busy_timeout=5000; ${DROP_VACUUM_MARK}`); } finally { db.close(); } }
  const rewritten = () => { const db = new DatabaseSync(at('messages.db'), { readOnly: true, timeout: 15000 }); try { return !!db.prepare('SELECT 1 AS x FROM transcript_index_state WHERE name=?').get(FORGET_VACUUM); } finally { db.close(); } };
  const asks = () => readFileSync(at('owed-asks'), 'utf8').split('\n').length - 1;
  writeFileSync(at('disk-floor'), '1');
  try {
    expect((await act({ action: 'notes-forget', phrase: 'nothing kept under this', idempotencyKey: `${Date.now()}-door-wait-byid` })).body.pending).toContain('disk-log');
    await expect.poll(() => existsSync(at('owed-asks')), { timeout: 30000 }).toBe(true);
    const before = asks();
    await expect.poll(asks, { timeout: 30000, interval: 5 }).toBeGreaterThan(before); // (just asked and refused: the next ask is a second away)
    // The timer may have counted the ask already. The held worker proves that the rewrite was admitted.
    writeFileSync(at('wait-by-id'), '1');
    rmSync(at('disk-floor'));
    await expect.poll(() => existsSync(at('rewrite-ready')), { timeout: 30000, interval: 5 }).toBe(true);
    const rewriting = asks();
    const during = !rewritten(), byId = await api('POST', '/api/memory/action?wait-by-id', { action: 'notes-forget', noteIds: [kept.body.note?.noteId] });
    expect(existsSync(at('by-id-arrived')), 'the worker held writes at HTTP arrival').toBe(true);
    expect({ during, status: byId.status, notes: byId.body.notes }).toEqual({ during: true, status: 200, notes: 1 });
    await expect.poll(c3Owed, { timeout: 60000 }).toBe(0);
    expect(asks(), 'the log was asked for once more after the Forget by id').toBeGreaterThan(rewriting);
  } finally {
    for (const name of ['disk-floor', 'wait-by-id', 'rewrite-ready', 'by-id-arrived']) rmSync(at(name), { force: true });
  }
}, 300000);

// A Forget by id whose door threw may have committed part of its work: its log row is the start's to finish, never the timer's to take.
it('C3-WAIT-THROW the rewrite asked for again leaves the log row of a Forget that threw for the next start', async () => {
  await upgradeFolder();
  const at = (name: string) => join(fixture.info.dataDir, name), act = (body: unknown) => api('POST', '/api/memory/action', body);
  const kept = await act({ action: 'remember', actionId: 'door-wait-throw', text: 'Keep ivory anvils.' });
  { const db = new DatabaseSync(at('messages.db')); try { db.exec(`PRAGMA busy_timeout=5000; ${DROP_VACUUM_MARK}`); } finally { db.close(); } }
  const rewritten = () => { const db = new DatabaseSync(at('messages.db'), { readOnly: true, timeout: 15000 }); try { return !!db.prepare('SELECT 1 AS x FROM transcript_index_state WHERE name=?').get(FORGET_VACUUM); } finally { db.close(); } };
  writeFileSync(at('disk-floor'), '1');
  try {
    const first = await act({ action: 'notes-forget', phrase: 'nothing kept under this', idempotencyKey: `${Date.now()}-door-wait-throw` });
    expect({ status: first.status, pending: first.body.pending?.includes('disk-log') }).toEqual({ status: 200, pending: true });
    coreExec("CREATE TRIGGER deny_note BEFORE DELETE ON notes BEGIN SELECT RAISE(ABORT,'delete unavailable'); END;");
    const threw = await act({ action: 'notes-forget', noteIds: [kept.body.note?.noteId] });
    coreExec('DROP TRIGGER deny_note');
    expect({ threw: threw.body.error, owed: c3Owed() }).toEqual({ threw: 'delete unavailable', owed: 1 });
    rmSync(at('disk-floor'));
    await expect.poll(rewritten, { timeout: 90000, message: 'the owed rewrite is done' }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 4000));
    expect(c3Owed(), 'the log row stays for the start').toBe(1);
    await startWithSwitch(true);
    expect(c3Owed()).toBe(0);
  } finally { rmSync(at('disk-floor'), { force: true }); coreExec('DROP TRIGGER IF EXISTS deny_note'); }
}, 300000);

// ASTRA f83e9cc276 High: the same forget by id sent again (same key) while the disk is still short finds its note gone, so it has no notebook
// line to clean; it still answers that the log is owed, never the core's stored answer while the freed pages keep the words.
it('C3-DISK-ID-RETRY a forget by id sent again while the disk is still short keeps saying the log is owed', async () => {
  await upgradeFolder();
  const file = join(fixture.info.dataDir, 'messages.db'), floor = join(fixture.info.dataDir, 'disk-floor');
  const kept = await api('POST', '/api/memory/action', { action: 'remember', actionId: 'door-disk-id', text: 'Keep amber rollers.' });
  const body = { action: 'notes-forget', noteIds: [kept.body.note?.noteId ?? 'n_000000000000'], idempotencyKey: `${Date.now()}-door-disk-id` };
  const db = new DatabaseSync(file);
  try { db.exec(`PRAGMA busy_timeout=5000; ${DROP_VACUUM_MARK}`); } finally { db.close(); }
  writeFileSync(floor, '1');
  try {
    const said = (answer: { status: number; body: Record<string, any> }) => ({ status: answer.status, notes: answer.body.notes, stored: answer.body.stored, pending: answer.body.pending?.includes('disk-log') ?? false, owed: c3Owed() });
    expect(said(await api('POST', '/api/memory/action', body))).toEqual({ status: 200, notes: 1, stored: false, pending: true, owed: 1 });
    expect(said(await api('POST', '/api/memory/action', body))).toEqual({ status: 200, notes: 1, stored: false, pending: true, owed: 1 });
  } finally { rmSync(floor, { force: true }); }
  await retryForget();
  await expect.poll(c3Owed, { timeout: 60000 }).toBe(0);
}, 120000);

// the same through the owner turn's memory_forget by id (memory/routes.ts, the other caller of forgetIdsWithNotebook)
it('C3-DISK-ID-RETRY-TOOL a memory_forget by id sent again while the disk is still short keeps saying the log is owed', async () => {
  await upgradeFolder();
  const file = join(fixture.info.dataDir, 'messages.db'), floor = join(fixture.info.dataDir, 'disk-floor');
  const bot = await make('Door fixture C3-DISK-ID-RETRY-TOOL', 'no-limits', 'memcoreseen');
  try {
    const [saved] = await run(bot, [save('The fixture keeps amber trolleys.', 'door-disk-id-tool')]);
    const forget = { route: FORGET, body: { noteIds: [saved?.result?.noteId ?? 'none'], idempotencyKey: `${Date.now()}-door-disk-id-tool` } };
    const db = new DatabaseSync(file);
    try { db.exec(`PRAGMA busy_timeout=5000; ${DROP_VACUUM_MARK}`); } finally { db.close(); }
    writeFileSync(floor, '1');
    try {
      const said = (call: Call | undefined) => ({ status: call?.status, notes: call?.result?.notes, stored: call?.result?.stored, pending: call?.result?.pending?.includes('disk-log') ?? false });
      const [first, again] = await run(bot, [forget, forget]);
      expect({ first: said(first), again: said(again), owed: c3Owed() })
        .toEqual({ first: { status: 200, notes: 1, stored: false, pending: true }, again: { status: 200, notes: 1, stored: false, pending: true }, owed: 1 });
    } finally { rmSync(floor, { force: true }); }
    await retryForget();
    await expect.poll(c3Owed, { timeout: 60000 }).toBe(0);
  } finally { await api('DELETE', `/api/bots/${bot.id}`).catch(() => null); }
}, 180000);

// H117 C3 OFF THE SERVING THREAD (MAIN-RULING n4:25282; owners: this row + the cure = q1026-forgetkill, rulings = MAIN; OPEN NO-OWNER none):
// the one VACUUM an upgraded folder owes runs in the owner's hand-back worker and the forget awaits it, so during the forget of a folder of
// FK_FILLER_MB (default 1024) of chat rows the serving thread never blocks 3 s: /api/health answers all along, an owner send typed during it
// is taken (202) and its line is in the chat after, and after the 200 no byte no row owns holds the words. Entry as above (a real start, the
// shipped Settings forget). Base 804cb468cd: the words stay (no VACUUM); IN-LINE (the VACUUM back on the serving thread): health stops.
// MAIN-RULING n4:26168 exact-once completion of an owner send typed during a VACUUM: its user line once, and the bot's answer to it once (the
// bot text lines between it and the next user line). Waits up to 60 s for both, then 2 s more so a late repeat is counted too.
async function sentOnce(threadId: string, marker: string): Promise<{ typed: number; answered: number }> {
  const read = async () => {
    const rows = ((await api('GET', `/api/threads/${threadId}/messages?limit=200`).catch(() => ({ body: {} }))).body.messages ?? []) as Array<Record<string, any>>;
    const at = rows.findIndex(row => row.role === 'user' && String(row.text ?? '').includes(marker)), next = rows.findIndex((row, n) => n > at && row.role === 'user');
    return { typed: rows.filter(row => row.role === 'user' && String(row.text ?? '').includes(marker)).length, answered: at < 0 ? 0 : rows.slice(at + 1, next < 0 ? undefined : next).filter(row => row.role === 'bot' && row.kind === 'text').length };
  };
  for (const until = Date.now() + 60000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 500))) { const now = await read(); if (now.typed > 0 && now.answered > 0) break; }
  await new Promise(resolve => setTimeout(resolve, 2000));
  return read();
}
it('C3-WORKER a Settings forget that owes the one VACUUM on a large upgraded folder keeps /api/health and owner sends answering and leaves no copy of the words', async () => {
  await upgradeFolder();
  const bot = await make('Door fixture C3-WORKER'), words = 'ochre tappets', mb = Number(process.env.FK_FILLER_MB ?? 1024);
  try {
    await run(bot, [], undefined, `Door turn ${++turn}. ${`The ${words} are mine and `.repeat(1500)}that is all.`);
    { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
    // the filler first: rows written after the old writer's patch would take its free pages and gap back
    fillChats(mb);
    oldWriterPatch(words, true);
    const planted = deadCopies(words).length;
    await startWithSwitch(true);
    const gaps: number[] = [], refused: number[] = [];
    let last = Date.now(), forgetting = true, sent = 0;
    const watch = (async () => { while (forgetting) { const at = Date.now(); const status = await fetch(fixture.info.url + '/api/health').then(response => response.status, () => 0); if (status !== 200) refused.push(status); gaps.push(Date.now() - last); last = Date.now(); await new Promise(resolve => setTimeout(resolve, 100 - Math.min(100, Date.now() - at))); } })();
    // MAIN-RULING n4:26168 (N-10): the owner's Stop control (Stop All, the public panic route) pressed during the VACUUM, then the owner
    // send typed while the forget still has not answered; both measured. Stop answering 200 is gated, its wait is reported (the shared 3 s
    // race is MAIN's ruling); the send is gated: taken, typed before the forget answered, and its line in the chat exactly once
    let sendMs = -1, stopMs = -1, stop = -1, answeredAt = 0, sentAt = 0, inVacuum = mb < 64;
    const walFile = join(fixture.info.dataDir, 'messages.db-wal'), walSize = () => { try { return statSync(walFile).size; } catch { return 0; } };
    const send = (async () => {
      // a large file: both go in together while the worker's VACUUM is writing its new copy (the log past 16 MB and still growing: Astra
      // r13, the forget's answer alone does not prove it); a small file's forget ends in well under a second, so they go in at once
      if (mb >= 64) {
        for (const until = Date.now() + 60000; Date.now() < until && !inVacuum;) { const before = walSize(); await new Promise(resolve => setTimeout(resolve, 50)); inVacuum = before >= 16 * 1048576 && walSize() > before; }
      } else await new Promise(resolve => setTimeout(resolve, 20));
      sentAt = Date.now();
      [stop, sent] = await Promise.all([
        api('POST', '/api/local-computer/interrupt', {}).then(answer => { stopMs = Date.now() - sentAt; return answer.status; }, () => 0),
        api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}. typed during the forget` }).then(answer => { sendMs = Date.now() - sentAt; return answer.status; }, () => 0)]);
    })();
    const t0 = Date.now(), forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-c3-worker` }).then(answer => answer.status, () => 0), took = Date.now() - t0;
    answeredAt = Date.now();
    await send; forgetting = false; await watch;
    // after the answer the old store's live copy is still owed (pending legacy-copy, removed by the start: C1-FREE-PAGES), so a raw read of the
    // log cannot tell it from a dead copy here; the log is read after the start in C3-KILL
    const left = deadCopies(words);
    // exactly once: the owner write line may try the send again, the send id makes it the same send (one user line, one answer, never two)
    const { typed, answered } = await sentOnce(bot.threadId, 'typed during the forget');
    const chat = await api('GET', `/api/threads/${bot.threadId}/messages?limit=200`).then(answer => JSON.stringify(answer.body), () => '');
    // re-pinned (q1026-forgetwindow r25, MAIN-RULING :36897 (4)): the owner's line is kept as said (DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1), so `kept`; the words stay out of the next engine input (items 3 and 9), so `engine`
    console.log(`C3-WORKER filler ${mb} MB file ${statSync(join(fixture.info.dataDir, 'messages.db')).size} bytes forget ${took} ms longest health gap ${Math.max(...gaps)} ms probes ${gaps.length} owner send answered in ${sendMs} ms, typed ${sentAt - t0} ms into the forget (answered at ${answeredAt - t0} ms, VACUUM writing then: ${inVacuum}), user lines ${typed}, answers ${answered}; Stop All ${stop} in ${stopMs} ms (Stop's and the send's waits reported, not gated)`);
    expect({ planted: planted > 0, forgot, left, blockUnder3s: Math.max(0, ...gaps) < 3000, refused, stop, sent, typedDuring: inVacuum && sentAt > 0 && sentAt < answeredAt, typed, answered, kept: chat.includes(`The ${words} are mine and`), engine: results().filter(entry => (entry.prompt ?? '').includes('typed during the forget')).map(entry => (entry.prompt ?? '').includes(words)) }, `C3-WORKER copies no row owns ${JSON.stringify(left.slice(0, 6))}; health gaps ${JSON.stringify(gaps.filter(gap => gap > 500))}`)
      .toEqual({ planted: true, forgot: 200, left: [], blockUnder3s: true, refused: [], stop: 200, sent: 202, typedDuring: true, typed: 1, answered: 1, kept: true, engine: [false] });
  } finally { await api('DELETE', `/api/bots/${bot.id}`).catch(() => null); } // a dead server never hides the row's own assertion
}, 600000);

// H117 C3 KILL DURING THE WORKER (MAIN-RULING n4:25282 "kill during the worker -> the next start finishes it"; the start's owed-forget
// finish, forget-one.ts finishOwedForgets, which kicks the same worker and runs its pass again when it reports). The Settings forget of a
// large upgraded folder is killed while its VACUUM runs; the next start serves (health) and, once its worker reports, no byte no row owns
// holds the words and no log row is left. Base 804cb468cd: the words stay.
it('C3-KILL a forget killed while the VACUUM worker runs is finished by the next start: no copy of the words, no owed row left', async () => {
  await upgradeFolder();
  const bot = await make('Door fixture C3-KILL'), words = 'russet cotters', mb = Number(process.env.FK_FILLER_MB ?? 1024);
  try {
    await run(bot, [], undefined, `Door turn ${++turn}. ${`The ${words} are mine and `.repeat(1500)}that is all.`);
    { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
    // the filler first: rows written after the old writer's patch would take its free pages and gap back
    fillChats(mb);
    oldWriterPatch(words, true);
    const planted = deadCopies(words).length;
    await startWithSwitch(true);
    let answered = false;
    const forget = api('POST', '/api/memory/action', { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-c3-kill` }).then(() => { answered = true; }, () => null);
    // the kill lands while the worker's VACUUM writes: its new copy of the file grows the log (a forget killed before its log row is N-9b)
    const walFile0 = join(fixture.info.dataDir, 'messages.db-wal'), walSize = () => { try { return statSync(walFile0).size; } catch { return 0; } };
    for (const until = Date.now() + 30000; Date.now() < until && !answered && walSize() < 50 * 1048576;) await new Promise(resolve => setTimeout(resolve, 50));
    const killedInside = !answered && walSize() >= 50 * 1048576;
    { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
    await forget;
    try { await startWithSwitch(true); } catch (error) { console.log(`C3-KILL start log tail\n${existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, 'utf8').split('\n').slice(-60).join('\n') : 'no log'}`); throw error; }
    const owed = () => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { return (db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)}`).get() as { n: number }).n; } finally { db.close(); } };
    for (const until = Date.now() + 120000; Date.now() < until && owed() > 0;) await new Promise(resolve => setTimeout(resolve, 500));
    const left = deadCopies(words), health = (await fetch(fixture.info.url + '/api/health')).status, walFile = join(fixture.info.dataDir, 'messages.db-wal'), wal = existsSync(walFile) && readFileSync(walFile).includes(words);
    expect({ planted: planted > 0, killedInside, health, owed: owed(), left, wal }, `C3-KILL copies no row owns after the start ${JSON.stringify(left.slice(0, 6))}`)
      .toEqual({ planted: true, killedInside: true, health: 200, owed: 0, left: [], wal: false });
  } finally { await api('DELETE', `/api/bots/${bot.id}`).catch(() => null); } // a dead server never hides the row's own assertion
}, 600000);

// H117 C3, the two kill/overlap paths of the owed VACUUM (q1026-forgetkill r12; owners: these rows + the cure = q1026-forgetkill, rulings =
// MAIN; OPEN NO-OWNER none). The folder is C3-KILL's (an upgraded folder an older build patched at FAST, the one VACUUM owed), smaller filler.
// CHAT-DELETE-AFTER-FORGET (MAIN-RULING n4:36152 item 7, ledger H264): the proof :34728 asked for before the chat delete is given any
// leftover copy. Real routes only: an owner turn, the shipped Settings forget (the owner's own line is kept as said, ADDENDUM 2 item 1),
// then the owner deletes that chat (DELETE /api/bots/:id). The byte scan is for words of the LINE the forgotten phrase does not hold,
// so the phrase's own record is never what it finds: no byte of messages.db or its log may still hold them. The folder is C3-VACUUM's
// (upgraded, the one VACUUM owed): a rewrite that leaves an old image of the kept line outside its row is what no chat delete reaches.
it('CHAT-DELETE-AFTER-FORGET a forget keeps the owner line, the owner then deletes that chat: no byte of messages.db or its log keeps the line', async () => {
  const words = 'zinc lanterns', line = 'quayside ledger';
  await upgradeFolder();
  const bot = await make('Door fixture CHAT-DELETE-AFTER-FORGET');
  let deleted: number | null = null;
  try {
    await run(bot, [], undefined, `Door turn ${++turn}. ${`The ${words} hang by the ${line} and `.repeat(1500)}that is all.`);
    { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
    oldWriterPatch(words, true);
    await startWithSwitch(true);
    const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-chat-delete` })).status;
    const chat = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body);
    const kept = rawCopies(line).length > 0;
    deleted = (await api('DELETE', `/api/bots/${bot.id}`)).status;
    let left = rawCopies(line);
    for (let waited = 0; left.length > 0 && waited < 30000; waited += 500) { await new Promise(resolve => setTimeout(resolve, 500)); left = rawCopies(line); }
    expect({ forgot, chat: [chat.includes(line), chat.includes('[forgotten]')], kept, deleted, left: left.map(entry => entry.replace(/: .*$/, '')) }, `CHAT-DELETE-AFTER-FORGET copies of the kept line after the chat delete ${JSON.stringify(left.slice(0, 6))}`)
      .toEqual({ forgot: 200, chat: [true, false], kept: true, deleted: 200, left: [] });
  } finally { if (deleted === null) await api('DELETE', `/api/bots/${bot.id}`); }
}, 300000);

// C3-KILL-EARLY (NEXT N-9b): the Settings forget is killed right after its chat rewrite commits (testing/lock-after-commit.ts, kill mode, armed
// on that UPDATE from forgetSpansInMessages), before anything after it ran: the next start still owes and finishes the VACUUM.
// C3-OVERLAP (NEXT N-13): after such a kill, a second Settings forget is sent while the start's worker writes; once it has answered, the start's
// pass still runs (no other start, no Try again): no owed row, no copy. 1 GB: the send waits out the writer hold's 3 s cap (db-busy.ts) and
// is inside its forget when the worker reports (at 384 MB the VACUUM ended inside that wait: no overlap). Base 804cb468cd: the words stay.
const c3Owed = () => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { return (db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)}`).get() as { n: number }).n; } finally { db.close(); } };

const c3SendState = (threadId: string, sendId: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
  try { return db.prepare('SELECT status, dispatched, message_id IS NOT NULL AS has_line FROM owner_sends WHERE thread_id=? AND send_id=?').get(threadId, sendId); }
  finally { db.close(); }
};

const loadDesktop = () => Promise.all([
  import(/* @vite-ignore */ new URL('../src/state/send-delivery.ts', import.meta.url).href),
  import(/* @vite-ignore */ new URL('../src/state/store.tsx', import.meta.url).href),
]);

async function prepareDesktopSend(bot: Bot, text: string, modules: Awaited<ReturnType<typeof loadDesktop>>) {
  const [{ createOutbox, createSendDelivery }, { api: desktopApi, readForgetStamp }] = modules;
  const fetchRequest = globalThis.fetch;
  const path = `/api/bots/${bot.id}/messages`, url = fixture.info.url, proof = headers;
  const attempts: Array<{ status: number; sendId: string; text: string; automatic: boolean; busy?: boolean }> = [];
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (request, init) => {
    if (typeof request !== 'string' || !request.startsWith('/')) return fetchRequest(request, init);
    const target = new URL(request, url);
    const response = await fetchRequest(target, { ...init, headers: { ...proof, 'content-type': 'application/json', connection: 'close' } });
    if (target.pathname === path && init?.method === 'POST') {
      const { sendId, text } = JSON.parse(String(init.body));
      const refusal = response.status === 503 ? await response.clone().json() as { code?: string; retryable?: boolean } : undefined;
      const busy = refusal && refusal.code === 'DATABASE_BUSY' && refusal.retryable === true;
      if (refusal && !busy) console.log('Send refusal', refusal);
      attempts.push({
        status: response.status, sendId, text, automatic: target.searchParams.has('autoRetry'),
        ...(refusal ? { busy } : {}),
      });
    }
    return response;
  });
  const pending = new Map<string, string>();
  const outbox = createOutbox({ getItem: (key: string) => pending.get(key) ?? null, setItem: (key: string, value: string) => { pending.set(key, value); } });
  const cancel = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  testFinished(() => { cancel.abort(); for (const timer of timers) clearTimeout(timer); transport.mockRestore(); });
  let stamp = await readForgetStamp(cancel.signal);
  expect(stamp.kind, 'the desktop has the stamp at the press').toBe('stamp');
  const receipt = vi.fn(), recover = vi.fn();
  const client = createSendDelivery({
    outbox, receipt, recover, showSending() {}, settleSending() {},
    pressStamp: () => stamp.kind === 'stamp' ? stamp.value : undefined,
    now: Date.now,
    setTimer(fn: () => void, ms: number) {
      if (cancel.signal.aborted) return;
      const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
      timers.add(timer);
    },
    post: (entry: { threadId: string; sendId: string; text: string; forgetStamp?: string }, signal?: AbortSignal, automatic?: boolean) => desktopApi(path, {
      method: 'POST', signal: signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal,
      body: JSON.stringify({ threadId: entry.threadId, sendId: entry.sendId, text: entry.text }),
      ...(automatic ? { autoRetry: { expect: entry.forgetStamp } } : {}),
    }),
  });
  const sendId = randomUUID();
  const press = () => client.submit({ kind: 'bot', botId: bot.id, threadId: bot.threadId, text, sendId, at: Date.now(), attempts: 0 });
  const pressAgain = async () => {
    const now = await readForgetStamp(cancel.signal);
    expect(now.kind, 'the new press has a stamp').toBe('stamp');
    expect(now, 'the second Forget changed the stamp').not.toEqual(stamp);
    stamp = now;
    await press();
  };
  return { press, attempts, sendId, receipt, recover, outbox, pressAgain, stamp, readStamp: () => readForgetStamp(cancel.signal) };
}

// N1 siblings (MAIN-RULING n4:26298/:26419, r16): the same window, the second forget sent another way. C3-OVERLAP-RETRY = the card's Try
// again (settings.ts forget-retry), or an owner turn asking the tool to forget its own words.
// C3-SCRUB-TIMEOUT (Astra r15 point 4): a reader the test holds open keeps the VACUUM's log past the ceiling, so the start's scrub runs
// out of its budget; the Settings forget is then refused 503 DATABASE_BUSY before its Stop (nothing stopped), not by the Stop's own write
// (503 durable_stop_failed). Each sibling row asserts its own second forget only; the owner send and N-13 stay with C3-OVERLAP.
type C3Row = { name: string; words: string; mb: number; overlap: boolean; second?: 'retry' | 'tool' | 'timeout' };
for (const row of [{ name: 'C3-KILL-EARLY', words: 'umber grommets', mb: 4, overlap: false }, { name: 'C3-OVERLAP', words: 'sienna ratchets', mb: 1024, overlap: true },
  { name: 'C3-OVERLAP-TOOL', words: 'copper ratchets', mb: 1024, overlap: true, second: 'tool' },
  { name: 'C3-OVERLAP-RETRY', words: 'russet ratchets', mb: 1024, overlap: true, second: 'retry' },
  { name: 'C3-SCRUB-TIMEOUT', words: 'teal ratchets', mb: 1024, overlap: true, second: 'timeout' }] as C3Row[]) {
  it(`${row.name} ${row.overlap ? 'a forget answered while the start finishes an owed VACUUM leaves that start\'s pass to run when it ends' : 'a Settings forget killed right after its words left the chat'}: no copy of the words, no owed row left`, async () => {
    const desktop = row.overlap && (!row.second || row.second === 'timeout') ? await loadDesktop() : undefined;
    await upgradeFolder();
    const bot = await make(`Door fixture ${row.name}`), words = row.words, id = `${row.name}-${Date.now()}`, said = `Door turn ${++turn}. ${`The ${words} are mine and `.repeat(1500)}that is all.`;
    const at = (name: string) => join(fixture.info.dataDir, name);
    const scrub = row.second === 'timeout' ? { arm: at('wait-by-id'), ready: at('rewrite-ready'), waiting: at('c3-scrub-waiting') } : undefined;
    try {
      await run(bot, [], undefined, said);
      { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
      fillChats(row.mb);
      oldWriterPatch(words, true);
      const planted = deadCopies(words).length;
      await startWithSwitch(true);
      // C3-OVERLAP-TOOL: the asking bot is made now, with no turn yet: a chat with a turn before the restart is refused the tool (outside mark, C3-TOOL)
      const asker = row.second === 'tool' ? await make(`Door fixture ${row.name} asker`, 'no-limits', 'memcoreseen') : undefined;
      // DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 1 removed the chat rewrite this was armed on; ADDENDUM 4 item 1: the same transaction now
      // records the line's id (forget-refs.ts recordForgetRefs inside forgetSpansInMessages), so the kill lands right after that commit
      armLockAfterCommit(fixture.info.dataDir, '^INSERT OR IGNORE INTO transcript_index_state\\(name, done, cursor, skipped\\) VALUES \\(\\?, 1, \\?, 0\\)$', -1, id, 'forgetSpansInMessages');
      await new Promise(resolve => setTimeout(resolve, 100)); // the seam reads its control file every 20 ms
      { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve));
        const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-${row.name.toLowerCase()}-forget` }).catch(error => ({ status: 0, body: String(error) }));
        // bounded: a seam that never fired fails at the row's own assertion (killed false), never as a hung row
        await Promise.race([gone, new Promise(resolve => setTimeout(resolve, 30000))]);
        console.log(`${row.name} forget answer ${JSON.stringify(answer).slice(0, 400)} seam ${JSON.stringify(lockAfterCommitLog(fixture.info.dataDir))}`); }
      const killed = lockAfterCommitLog(fixture.info.dataDir).includes(`killed ${id}`);
      // The restarted process has a fresh fired set. Never re-arm the crash on the next forget.
      rmSync(join(fixture.info.dataDir, "lock-after-commit.json"), { force: true });
      const walFile = join(fixture.info.dataDir, 'messages.db-wal'), walSize = () => { try { return statSync(walFile).size; } catch { return 0; } };
      if (scrub) { writeFileSync(scrub.arm, '1'); writeFileSync(scrub.waiting, ''); }
      await startWithSwitch(true);
      const ownerText = `Door turn ${++turn}. typed during the start's VACUUM`;
      let overlapped = !row.overlap, second = 0, secondBody = '', owedAtPass = -1;
      let overlapSend: Awaited<ReturnType<typeof prepareDesktopSend>> | undefined;
      if (row.overlap) {
        // the start's worker is writing its new copy of the file (the log grows) when the second forget is sent
        const overlapBytes = 16 * 1048576;
        const admissionBytes = row.second === 'timeout' ? (await import('./wal-maintenance.ts')).WAL_ADMISSION_BYTES : undefined;
        if (scrub) await expect.poll(() => existsSync(scrub.ready), { timeout: 60000 }).toBe(true);
        else for (const until = Date.now() + 60000; Date.now() < until && walSize() < overlapBytes;) await new Promise(resolve => setTimeout(resolve, 20));
        overlapped = (scrub ? existsSync(scrub.ready) : walSize() >= overlapBytes) && c3Owed() > 0;
        if (row.second) {
          let hold: DatabaseSync | undefined, called: number | undefined, retryAfter = '';
          if (row.second === 'timeout') { hold = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); hold.exec('BEGIN'); hold.prepare('SELECT count(*) AS n FROM messages').get(); }
          const typedText = 'Typed while the disk log is held.';
          let delivery: Awaited<ReturnType<typeof prepareDesktopSend>> | undefined, first: Promise<void> | undefined;
          try {
            if (hold && desktop) delivery = await prepareDesktopSend(bot, typedText, desktop);
            const f0 = Date.now();
            if (row.second === 'tool') {
              writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['violet pulleys'] } }]));
              const before = results().length;
              const asked = `Door turn ${++turn}. Forget violet pulleys.`, typedTool = (await api('POST', `/api/bots/${asker!.id}/messages`, { threadId: asker!.threadId, text: asked })).status;
              for (const until = Date.now() + 120000; typedTool === 202 && results().length <= before && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
              called = results()[before]?.calls[0]?.status;
              if (called) await forgetEnded(asker!);
              const chat = await api('GET', `/api/threads/${asker!.threadId}/messages?limit=100`);
              const lines = chat.body.messages?.filter((line: { role: string }) => line.role === 'user');
              // Re-pinned to _small/DESIGN-FORGET-FENCE-1216.md ADDENDUM 2 items 1 and 9 (MAIN-RULING :34511/:34571, as G1-OUTSIDE and W4-CHAT-TOOL):
              // the asking line is kept as said, and the asker's next engine input is handed none of the words
              // (the next prompt must carry the next line itself, so a turn that never ran or an empty prompt is no pass)
              const nextLine = `Door turn ${++turn}. Next after the forget.`, at = results().length;
              if (called) await run(asker!, [], undefined, nextLine);
              const prompt = results()[at]?.prompt ?? '', handed = [prompt.includes(nextLine), prompt.includes('violet pulleys')];
              secondBody = `typed ${typedTool} called ${called} lines ${JSON.stringify(lines?.map((line: { text: string }) => line.text))} handed ${JSON.stringify(handed)}`;
              second = typedTool === 202 && lines?.length === 1 && lines[0].text === asked && handed[0] && !handed[1] ? called ?? 0 : 0;
            } else {
              if (admissionBytes !== undefined) expect(walSize(), 'the second Forget is submitted below the WAL ceiling').toBeLessThan(admissionBytes);
              const request = fetch(fixture.info.url + '/api/memory/action', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(row.second === 'retry' ? { action: 'forget-retry' } : { action: 'notes-forget', phrase: 'nothing kept under this', idempotencyKey: `${Date.now()}-door-${row.name.toLowerCase()}-second` }) }).catch(() => null);
              if (delivery && scrub && admissionBytes !== undefined) {
                // The HTTP writer gate can wait while the WAL grows. Observe the actual Forget wait before releasing the rewrite.
                await expect.poll(() => readFileSync(scrub.waiting, 'utf8'), { timeout: 60000 }).toBe('1');
                expect(walSize(), 'the Forget reaches its wait below the WAL ceiling').toBeLessThan(admissionBytes);
                rmSync(scrub.ready);
                await expect.poll(walSize, { timeout: 60000, message: 'the WAL reaches the ceiling before the send' }).toBeGreaterThanOrEqual(admissionBytes);
                first = delivery.press();
              }
              const answer = await request;
              second = answer?.status ?? 0; secondBody = answer ? (await answer.text()).slice(0, 300) : ''; retryAfter = answer?.headers.get('retry-after') ?? '';
            }
            console.log(`${row.name} second ${row.second} ${second} in ${Date.now() - f0} ms ${secondBody} retry-after ${retryAfter} (log ${walSize()} bytes)`);
            // The tool can receive 409 because its Forget stops the turn that requested it.
            const answered = row.second === 'timeout' ? (second === 503 && secondBody.includes('DATABASE_BUSY') && !secondBody.includes('durable_stop_failed') && retryAfter !== '' ? 'refused before its Stop' : `${second} ${secondBody}`)
              : second === 200 || row.second === 'tool' && second === 409 ? 'answered' : `${second} ${secondBody}`;
            expect({ overlapped, second: answered }, `${row.name} the second forget (${row.second}) sent during the start's VACUUM`).toEqual({ overlapped: true, second: row.second === 'timeout' ? 'refused before its Stop' : 'answered' });
            if (delivery) {
              expect(await delivery.readStamp(), 'the early refusal keeps the desktop Forget stamp').toEqual(delivery.stamp);
              await first;
              expect(delivery.attempts[0]).toEqual({ status: 503, sendId: delivery.sendId, text: typedText, automatic: false, busy: true });
              expect(c3SendState(bot.threadId, delivery.sendId), 'the busy response arrived before a send row was written').toBeUndefined();
              expect(delivery.outbox.list()).toEqual([expect.objectContaining({ sendId: delivery.sendId, text: typedText })]);
            }
          } finally { hold?.exec('ROLLBACK'); hold?.close(); if (asker) await api('DELETE', `/api/bots/${asker.id}`).catch(() => null); }
          if (row.second === 'timeout') {
            await expect.poll(c3Owed, { timeout: 120000, interval: 500, message: 'the start settles its owed work after the reader closes' }).toBe(0);
          }
          if (delivery) {
            await expect.poll(() => delivery!.receipt.mock.calls.length, { timeout: 120000, interval: 500 }).toBe(1);
            expect(delivery.attempts.at(-1)).toEqual({ status: 202, sendId: delivery.sendId, text: typedText, automatic: true });
            expect(delivery.attempts.filter(attempt => attempt.status === 202)).toHaveLength(1);
            expect(delivery.attempts.every(attempt => attempt.sendId === delivery!.sendId && attempt.text === typedText)).toBe(true);
            expect(delivery.recover).not.toHaveBeenCalled();
            expect(delivery.outbox.list()).toEqual([]);
            const receipt = delivery.receipt.mock.calls[0]?.[1];
            const sent = await sentOnce(bot.threadId, typedText);
            const { ok, queued, held, cancelled, failure, unconfirmed } = receipt ?? {};
            expect(sent, `automatic send receipt ${JSON.stringify({ ok, queued, held, cancelled, failure, unconfirmed, state: receipt?.receipt?.state, row: c3SendState(bot.threadId, delivery.sendId) })}`)
              .toEqual({ typed: 1, answered: 1 });
          }
          return;
        }
        if (!desktop) throw new Error('The desktop fixture was not loaded');
        const f0 = Date.now();
        const reader = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true });
        let secondRequest: Promise<number>;
        try {
          // Pin the rewrite through the first send's receipt so the two Forget stamps can be observed across a real busy answer.
          reader.exec('BEGIN');
          reader.prepare('SELECT count(*) FROM sqlite_schema').get();
          overlapSend = await prepareDesktopSend(bot, ownerText, desktop);
          const first = overlapSend.press();
          secondRequest = api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'nothing kept under this', idempotencyKey: `${Date.now()}-door-${row.name.toLowerCase()}-second` }).then(answer => { secondBody = JSON.stringify(answer.body).slice(0, 300); return answer.status; }, () => 0);
          await first;
        } finally { reader.close(); }
        second = await secondRequest;
        console.log(`${row.name} second forget ${second} in ${Date.now() - f0} ms ${secondBody} (log ${walSize()} bytes)`); // N-10: what refused it, if anything
      }
      for (const until = Date.now() + 120000; Date.now() < until && c3Owed() > 0;) await new Promise(resolve => setTimeout(resolve, 500));
      // what the start left, read BEFORE the diagnostic Try again below (Astra r13: a retry must never hide it)
      const left = deadCopies(words), wal = existsSync(walFile) && readFileSync(walFile).includes(words);
      // ADDENDUM 2 item 1 (ledger H264 pass bar, as C3-VACUUM): the owner's line is still in the chat as said, so a clean byte scan never
      // comes from a forget that rewrote or dropped the line. Read once the start's pass is done (owed 0 just before the read; a wait above
      // that ran out never lets a later owed 0 stand for a chat read while the pass still ran)
      const owedAtChat = c3Owed(), chat = await chatKeeps(bot, said);
      if (row.overlap) {
        // N-13 diagnosis (NEXT r12): what the start's worker and the forgets said, from the server's own log
        const said = existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, 'utf8').split('\n').filter(line => /vacuum|reclaim|forget|\[turn\]|\[send|queue/i.test(line) && !/backfill: database busy/.test(line)).slice(-30) : ['no log'];
        // N-13 diagnosis: the start's pass after the worker reports checks the log once (forget-one.ts finishOwedForgets: wal_checkpoint
        // TRUNCATE); an owner turn running then makes it busy. The owner's Try again, pressed once the chat is quiet, says whether that is all
        owedAtPass = c3Owed(); const retry = owedAtPass > 0 ? (await api('POST', '/api/memory/action', { action: 'forget-retry' })).status : 0;
        console.log(`${row.name} N-13 owed before Try again ${owedAtPass}, Try again ${retry}, owed after ${c3Owed()}`);
        console.log(`${row.name} second forget ${second}, owed ${c3Owed()}\n${said.join('\n')}`);
      }
      // N-13 on its own (r14): the start's pass after its worker reports leaves no owed row and no copy, whatever N-10's second forget answered
      expect({ planted: planted > 0, killed, overlapped, owed: row.overlap ? owedAtPass : c3Owed(), owedAtChat, left, wal, chat }, `${row.name} N-13 the start's pass left ${JSON.stringify(left.slice(0, 6))}`)
        .toEqual({ planted: true, killed: true, overlapped: true, owed: 0, owedAtChat: 0, left: [], wal: false, chat: [true, false] });
      // N-10 on its own (r15): the second Settings forget waits for the start's VACUUM and the scrub of its log (forget-one.ts
      // forgetWritesSettled) before its Stop's first write, so the log's ceiling or a held lock never refuses it (503 durable_stop_failed /
      // DATABASE_BUSY). A 409 MEMORY_FORGET_TURN_RUNNING is N-14 shape A (S4: it stops the owner turn typed just before it, whose close is not
      // confirmed), so it is not N-10's
      const n10 = second === 200 || second === 409 && secondBody.includes('MEMORY_FORGET_TURN_RUNNING') ? 'answered' : `${second} ${secondBody}`;
      if (row.overlap) expect({ overlapped, second: n10 }, `${row.name} N-10 the second forget sent during the start's VACUUM`).toEqual({ overlapped: true, second: 'answered' });
      const health = (await fetch(fixture.info.url + '/api/health')).status;
      expect({ second: row.overlap ? second : 200, health }).toEqual({ second: 200, health: 200 });
      if (overlapSend) {
        const post = { sendId: overlapSend.sendId, text: ownerText, automatic: false };
        if (overlapSend.attempts[0]?.status === 503) {
          await expect.poll(() => overlapSend!.recover.mock.calls.length, { timeout: 60000 }).toBe(1);
          expect(overlapSend.attempts).toEqual([{ ...post, status: 503, busy: true }]);
          expect(overlapSend.recover.mock.calls[0]?.[0]).toMatchObject({ sendId: post.sendId, text: ownerText });
          expect(overlapSend.receipt).not.toHaveBeenCalled();
          expect(JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=200`)).body)).not.toContain(ownerText);
          await overlapSend.pressAgain();
          expect(overlapSend.attempts).toEqual([{ ...post, status: 503, busy: true }, { ...post, status: 202 }]);
        } else {
          expect(overlapSend.attempts).toEqual([{ ...post, status: 202 }]);
          expect(overlapSend.recover).not.toHaveBeenCalled();
        }
        expect(overlapSend.receipt).toHaveBeenCalledTimes(1);
        expect(overlapSend.outbox.list()).toEqual([]);
        expect(await sentOnce(bot.threadId, ownerText)).toEqual({ typed: 1, answered: 1 });
      }
    } finally {
      for (const path of Object.values(scrub ?? {})) rmSync(path, { force: true });
      await api('DELETE', `/api/bots/${bot.id}`).catch(() => null);
    } // a dead server never hides the row's own assertion
  }, 600000);
}

// H117 C3 on the TOOL ROUTE (NEXT r10 H-c: forgetOne's call site, forget-one.ts forgetOne step 4): a real owner turn's memory_forget {words}
// over an upgraded folder owing the VACUUM (the H117-FREE-PAGE sequence: the line, an empty turn, the forget). Base 804cb468cd: the words stay.
it('C3-TOOL a memory_forget in a real turn over an upgraded folder leaves no copy of the words in any byte of messages.db no row owns', async () => {
  await upgradeFolder();
  const bot = await make('Door fixture C3-TOOL', 'no-limits', 'memcoreseen'), words = 'amber sprockets';
  try {
    await run(bot, [], undefined, `Door turn ${++turn}. ${`The ${words} are mine and `.repeat(1500)}that is all.`);
    { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
    oldWriterPatch(words, true);
    const planted = deadCopies(words).length;
    await startWithSwitch(true);
    // the chat of a turn before the restart carries an outside mark (external-marks.ts, turn-start:carried) and the tool refuses a forget
    // there (MEMORY_FORGET_OUTSIDE_TURN, a setup refusal, r10): the forget is a fresh bot's own owner turn; its VACUUM is of the whole file
    const asker = await make('Door fixture C3-TOOL asker', 'no-limits', 'memcoreseen');
    let called: number | undefined, ended = '';
    try {
      await run(asker, [], undefined, 'Nothing to keep here.');
      writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: [words] } }]));
      const before = results().length;
      expect((await api('POST', `/api/bots/${asker.id}/messages`, { threadId: asker.threadId, text: `Door turn ${++turn}.` })).status).toBe(202);
      for (const until = Date.now() + 60000; results().length <= before && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
      // the forget stops its own turn first (forget-one.ts stopFirst), so the engine reads a bare 409 when it ran; a gate refusal is 403
      called = results()[before]?.calls[0]?.status;
    } finally { ended = await forgetEnded(asker); await api('DELETE', `/api/bots/${asker.id}`); }
    const forgot = called === 409 || called === 200;
    const left = deadCopies(words);
    expect({ planted: planted > 0, forgot, ended, left }, `C3-TOOL called ${called} results ${JSON.stringify(results().slice(-1)).slice(0, 300)}; copies no row owns ${JSON.stringify(left.slice(0, 6))}`)
      .toEqual({ planted: true, forgot: true, ended: 'open', left: [] });
  } finally { await api('DELETE', `/api/bots/${bot.id}`).catch(() => null); } // a dead server never hides the row's own assertion
}, 300000);

// H117 C2 fail closed (design 4 C2, W7): a file that cannot hand pages back (auto_vacuum=0; a 1.0.26 folder, so no VACUUM is owed) keeps its
// free pages, and the forget says so: pending "disk-log", stored false. Entry as above. Base 804cb468cd: the answer says nothing is left.
it('C2-PENDING a Settings forget over a file that cannot hand free pages back says pending "disk-log" and stored false while a free page holds the words', async () => {
  await upgradeFolder();
  const bot = await make('Door fixture C2-PENDING'), words = 'sienna grommets';
  try {
    await run(bot, [], undefined, `Door turn ${++turn}. ${`The ${words} are mine and `.repeat(1500)}that is all.`);
    { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
    { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db')); try { db.exec('PRAGMA auto_vacuum=NONE; VACUUM; PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); } }
    oldWriterPatch(words, false);
    await startWithSwitch(true);
    const answer = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-c2-pending` });
    const free = deadCopies(words).filter(copy => /:free/.test(copy)), said = JSON.stringify(answer.body);
    // the pending is owed, not only said: the log row (forget-one.ts settle's bot_id '' row) is in the file, so the next start retries it
    const logRow = (() => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { return Boolean(db.prepare(`SELECT 1 FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id=''`).get()); } finally { db.close(); } })();
    expect({ status: answer.status, free: free.length > 0, diskLog: said.includes('"disk-log"'), stored: said.includes('"stored":false'), logRow }, `C2-PENDING answer ${said.slice(0, 400)}; free copies ${JSON.stringify(free.slice(0, 4))}`)
      .toEqual({ status: 200, free: true, diskLog: true, stored: true, logRow: true });
  } finally { await api('DELETE', `/api/bots/${bot.id}`); }
}, 300000);

// C2-NOHANDBACK (MAIN q1026-portmem r4, the secure_delete row; owners: this row = q1026-portmem, the cure = q1026-forgetkill, rulings = MAIN;
// OPEN NO-OWNER none): a file that cannot hand pages back (auto_vacuum=0, a 1.0.26 folder: no VACUUM owed) keeps every page it frees, so only
// secure_delete=ON on the server's own connection (database.ts, n4:25283) zeroes the old overflow pages of the owner's long line when its
// real turn patches the line. Nothing an older build wrote is planted: every copy here is one this server made. Entry: a started server, a
// real turn (POST /api/bots/:id/messages), the shipped Settings forget; raw bytes (log over file) read after its answer. Base 0e5d77e00d
// (FAST on the connection) and the FAST mutant: the turn's freed pages keep the words, and nothing hands them back.
it('C2-NOHANDBACK a Settings forget over a file that cannot hand pages back leaves no copy of the words on a free page of messages.db that this server freed', async () => {
  await upgradeFolder();
  const bot = await make('Door fixture C2-NOHANDBACK'), words = 'saffron castors';
  try {
    { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
    { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db')); try { db.exec('PRAGMA auto_vacuum=NONE; VACUUM; PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); } }
    await startWithSwitch(true);
    await run(bot, [], undefined, `Door turn ${++turn}. ${`The ${words} are mine and `.repeat(1500)}that is all.`);
    const vacuum = (() => { const db = new DatabaseSync(join(fixture.info.dataDir, 'messages.db'), { readOnly: true }); try { return Number((db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum); } finally { db.close(); } })();
    const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: words, idempotencyKey: `${Date.now()}-door-c2-nohandback` })).status;
    const free = [...rawCopies(words).filter(entry => / page \d+:free/.test(entry)), ...unrecordedLines(words)], recorded = await wordsRecorded(bot, words);
    const chat = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body);
    // ADDENDUM 2 item 1: the line is kept as said and recorded for the engine filter; no free page this server freed holds the words
    expect({ vacuum, forgot, free, recorded, chat: [chat.includes(words), chat.includes('[forgotten]')] }, `C2-NOHANDBACK free copies after the answer ${JSON.stringify(free.slice(0, 6))}`)
      .toEqual({ vacuum: 0, forgot: 200, free: [], recorded: true, chat: [true, false] });
  } finally { await api('DELETE', `/api/bots/${bot.id}`); }
}, 300000);

// q1026-forgetfree, MAIN-RULING H117 PROVE THE GUESS (n4:24631; owners: this row + the design page = q1026-forgetfree, the cure's build =
// q1026-forgetkill, forget code = q1025-memraw-forget line, rulings = MAIN; OPEN NO-OWNER none). A defensive check of our own Forget with
// made-up words, decided by construction: the owner says a long line (its row has overflow pages) in a real turn, whose own patches of the
// row keep the words (secure_delete=FAST, database.ts: the old overflow pages go to the free list as they are), then a real owner turn's
// memory_forget {words} answers and ends. Entry: the shipped tool route of a started server; nothing is killed. Then the raw bytes: no page
// of messages.db or memcore.db, live or free (":free" = on the free list, ":gap of T"/":freeblock of T"/":overflow-tail of T" = bytes of a page of table T that no row owns), and no
// frame of either log holds the words. A GUARD, named so: green on dev/1026-next cd8d87f540 (this route leaves no copy for this chat); the
// copy on a free page is made by the writers in server/forget-free-pages-1026.test.ts (RED there until the cure is built).
it('H117-FREE-PAGE after a words forget of a long line has answered, no page of messages.db or of the core file, live or free, and no frame of their logs holds the words', async () => {
  const spare = ((await api('GET', '/api/bots')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture h117 free');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture h117 free', 'no-limits', 'memcoreseen'), words = 'vellum quorbits';
  try {
  const said = `${words} and `.repeat(900);
  await run(bot, [], undefined, said);
  await run(bot, []);
  const [forgot] = await run(bot, [{ route: FORGET, body: { words: [words] } }]);
  const ended = await forgetEnded(bot);
  // what the forget still owes (the 1.0.24 copy of the old memory layer, its answer's "legacy-copy": before this start the row
  // memory_source_versions.payload still held the words) is done by the next start before it serves
  await startWithSwitch(true);
  const copies = (file: string): string[] => {
    const name = basename(file), main = existsSync(file) ? readFileSync(file) : Buffer.alloc(0), log = existsSync(`${file}-wal`) ? readFileSync(`${file}-wal`) : Buffer.alloc(0);
    // each copy is placed by a walk from sqlite_schema (server/testing/sqlite-page-places.ts): the table that owns the page is named
    const places = sqlitePagePlaces(main), found = places.find(words).map(copy => `${name} ${copy}`);
    for (let at = log.indexOf(words); at >= 0; at = log.indexOf(words, at + 1)) found.push(`${name}-wal frame ${Math.floor((at - 32) / (24 + places.size))}`);
    return [...new Set(found)];
  };
  const mdb = join(fixture.info.dataDir, 'messages.db'), left = [...copies(mdb), ...copies(corePath())];
  // which stored rows still hold the words (a live copy is a different finding from a free page): read-only, after the bytes were read
  const rows: string[] = [];
  { const db = new DatabaseSync(mdb, { readOnly: true });
    try { for (const table of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>) {
      try { for (const column of db.prepare(`PRAGMA table_info("${table.name}")`).all() as Array<{ name: string }>)
        if (db.prepare(`SELECT 1 FROM "${table.name}" WHERE instr(CAST("${column.name}" AS TEXT), ?) LIMIT 1`).get(words)) rows.push(`${table.name}.${column.name}`); } catch { /* a virtual table without its module */ }
    } } finally { db.close(); } }
  const chat = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body), recorded = await wordsRecorded(bot, words);
  // ADDENDUM 2 item 1: the owner's line is kept (rows of messages, its own cells and overflow pages) and recorded for the engine filter; no
  // other row, no page of the core file, no page or tail no row owns and no frame of either log holds the words
  const besideChat = [...left.filter(copy => !/^messages\.db page \d+:(cell|overflow) of messages$/.test(copy)), ...unrecordedLines(words)];
  expect({ ended, chat: [chat.includes(words), chat.includes('[forgotten]')], recorded, rows: rows.filter(row => !/^messages\.(text|json)$/.test(row)), keptRow: rows.includes('messages.text'), free: left.filter(copy => !ownedByRow(copy)).length, besideChat },
    `H117-FREE-PAGE answer ${forgot?.status} ${JSON.stringify(forgot?.result ?? null).slice(0, 300)}; copies ${JSON.stringify(left.slice(0, 8))}`)
    .toEqual({ ended: 'open', chat: [true, false], recorded: true, rows: [], keptRow: true, free: 0, besideChat: [] });
  } finally { await api('DELETE', `/api/bots/${bot.id}`); }
}, 300000);
}

if (group === 'HeldRecovery') {
// (The "no memory mount after a restart" seen since r34 was the product setting memory aside after a words forget: C1-RESTART-MEMORY.)
// q1025-memraw-forget r34, rev 5d witness C1 (crash table row "after step 4, before 6"). Entry: the shipped tool route of a started server
// (a real owner turn's memory_forget {words}), a real SIGKILL of the server and a real start on the same data folder (server/index.ts
// finishOwedForgets before any turn). A second connection holds a read transaction on messages.db, so step 4's log scrub waits (up to 5 s);
// the kill fires when a third connection sees this bot's word-free call row. The same commit rewrote the chat, and the reader holds
// the log scrub open. Base c2571a2843: the {words} call is refused at
// the core door (door.ts:174), so the notebook line, the chat row and the bytes still hold the words after the restart.
it('C1-KILL-STEP4 a words forget killed while its log scrub waits is finished by the next start before it serves: the notebook line holding the words is gone, the call row is deleted, the chat and messages.db and its log hold no copy; a line without the words stays', async () => {
  // the suite has reached MAX_WORKSPACE_BOTS by here: one bot of a row that has finished is deleted first (G1-OUTSIDE runs early instead)
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture c1 kill');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture c1 kill', 'no-limits', 'memcoreseen');
  try {
  const folder = join(fixture.info.dataDir, 'workspaces', bot.id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'MEMORY.md'), '- The fixture keeps cerise toggles in the shed.\n- The fixture keeps jade toggles in the attic.\n');
  const said = 'The cerise toggles are mine.';
  await run(bot, [], undefined, said);
  const mdb = join(fixture.info.dataDir, 'messages.db');
  const owed = (botId?: string) => { const db = new DatabaseSync(mdb, { readOnly: true });
    try { return Number(db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE ? IS NULL OR bot_id=?`).get(botId ?? null, botId ?? null)?.n); }
    finally { db.close(); } };
  const reader = new DatabaseSync(mdb);
  let sent: number, atKill = '';
  // H117 (MAIN-RULING n4:24398): a red here said only "bytes: true". The message now says what the owed record held at the kill and after
  // the start, and where each copy is: a page of messages.db (":free" = on its freelist) or a frame of its log (page, frame), with the text
  // around it. 121 runs on dev/1026-next (quiet, 4 and 8 at once, the whole file) all had one call row at the kill, none after the start
  // and no copy at the first read. Only the retained chat frame may wait for a checkpoint.
  const owedRows = () => { const db = new DatabaseSync(mdb, { readOnly: true });
    try { return db.prepare(`SELECT bot_id='' AS log,count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} GROUP BY 1`).all(); } finally { db.close(); } };
  try {
    reader.exec('BEGIN'); reader.prepare('SELECT count(*) AS n FROM sqlite_schema').get();
    writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['cerise toggles'] } }]));
    sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    await expect.poll(() => owed(bot.id), { interval: 10, timeout: 15000 }).toBeGreaterThan(0);
    atKill = JSON.stringify(owedRows());
    const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone;
  } finally { if (reader.isTransaction) reader.exec('ROLLBACK'); reader.close(); }
  await startWithSwitch(true);
  const atStart = owedRows(), kept = '- The fixture keeps jade toggles in the attic.\n';
  expect({ notebook: readFileSync(join(folder, 'MEMORY.md'), 'utf8'), owed: atStart }, `C1-KILL-STEP4 at first answer; owed at the kill ${atKill}`)
    .toEqual({ notebook: kept, owed: [] });
  // ADDENDUM 2 item 1: the owner's line is kept as said and recorded for the engine filter; no other byte of messages.db or its log holds the words
  const bytes = await copiesOnceLogSettled('cerise toggles', bot, said), recorded = await lineRecorded(bot, said);
  const chat = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body);
  expect({ sent, notebook: readFileSync(join(folder, 'MEMORY.md'), 'utf8'), owed: owed(), bytes, recorded, chat: [chat.includes(said), chat.includes('[forgotten]')] },
    `C1-KILL-STEP4 owed at the kill ${atKill}, after the start ${JSON.stringify(atStart)}; copies ${JSON.stringify(bytes.slice(0, 4))}`)
    .toEqual({ sent: 202, notebook: kept, owed: 0, bytes: [], recorded: true, chat: [true, false] });
  } finally { await api('DELETE', `/api/bots/${bot.id}`); }
}, 300000);


// Astra q1025-memraw-forget 009db922c4 :13634 / Fable :13633 High (rev 5d section 2, forget-one.ts finishOwedForgets: the start's TRUNCATE
// of messages.db before any turn). C1-KILL-STEP4 stays green with that step removed (m-c1-nockpt): its reader lets go before the restart,
// so the start's other writes and the log checkpointer cut the log back anyway. Here the reader keeps its read transaction across the kill
// and the next start, so nothing can cut the log back: the old pages (the chat line with the words) stay in messages.db and its log. That
// start must not serve a turn (MEMORY_FORGET_UNFINISHED "messages log busy"), the call row kept; once the reader lets go, the next start
// finishes the forget and the bytes hold no copy. MAIN-RULING n4:21198 floor (q1026-fix-unstick1, ledger SR03): "no start is ever refused for
// an owed forget"; a start that cannot finish one serves with every turn held (the gate stuck, as a live stuck forget leaves it: 409
// memory_busy), so 'start stops' became 'starts, and a turn sent to it is never served (no prompt reaches the engine)'. Row 4 (the ruling's
// own case): the bot's notes file is a link the forget cannot change; its cause is removed by putting a plain file back. Base eb80f46b1b:
// the start stops (MEMORY_FORGET_UNFINISHED). Entry: as C1-KILL-STEP4 (shipped tool route, real SIGKILL, real start on the same folder).
// Base c2571a2843 (the {words} call is refused at the core door, no forget is owed at start): the held start serves with the words in the file.
// SITES: the start's TRUNCATE steps in finishOwedForgets, one row each: messages.db (forget-one.ts `if (!truncate(db))`) and the core file
// (switch on: `truncate(openMemcore(DATA_DIR).database)`; switch off: `truncate(index.database)` of a MemoryIndex). q1026-memint r52
// (DESIGN-MEMINT-SWITCHOFF-1026 rev 2a R1, MAIN-RULING :15242): the switch-off core row is now "refused, nothing changed": that start beside
// the core file stops with MEMORY_CORE_NEEDS_SWITCH before finishOwedForgets (its switch-off truncate is deleted), the call row kept. The core row's reader holds memcore.db; its words are not asserted (the
// core keeps notes, not this chat line), only that the start stops on that log and keeps the call row.
// DESIGN-FORGETSTART-1026 rev 1 (MAIN-RULING :21288, q1026-fix-unstick1 r5): the held start holds only the bots its unfinished call rows name;
// the log row holds nobody. So the messages.db row (a busy log, every other part finished) now serves A (W-START-LOG); a second bot B, outside
// the tool forget's row of A, is served in every switch-on row (W-START-CORE / W-START-NB: on the floor cfc37d2681 every bot is held, B's turn
// never reaches the engine). Row 4 also presses Try again on the Settings memory route (POST /api/memory/action forget-retry) in the same
// server: with the link still there A stays held and the row stays; with a plain file put back the pass finishes, A's notes lose the words and
// A's next turn is served, no restart (W-RETRY; the floor has no such action, 400). Base for these rows: cfc37d2681.
it.each([['messages.db', 'messages log busy', true], ['memcore.db', 'core log busy', true], ['memcore.db', 'core log busy', false], ['MEMORY.md', 'notebook', true]] as const)('C1-KILL-HELD %s, %s, switch on %s: a words forget killed while that file cannot be finished, started again with the cause still there: the start goes on, only the bot of an unfinished call row is held (the log row holds nobody), another bot is served (switch off: R1 refuses the start), Try again finishes it without a restart once the cause is gone, and the next start finishes the rest', async (heldFile, busy, on) => {
  for (const spare of ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).filter(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture c1 held' && entry.name !== 'Door fixture c1 other').slice(0, 2))
    expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture c1 held', 'no-limits', 'memcoreseen');
  const other = await make('Door fixture c1 other', 'no-limits', 'memcoreseen');
  const mdb = join(fixture.info.dataDir, 'messages.db');
  let reader: DatabaseSync | undefined;
  try {
  const folder = join(fixture.info.dataDir, 'workspaces', bot.id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'MEMORY.md'), '- The fixture keeps umber toggles in the shed.\n- The fixture keeps jade toggles in the attic.\n');
  const said = 'The umber toggles are mine.';
  await run(bot, [], undefined, said);
  const owed = () => { const db = new DatabaseSync(mdb, { readOnly: true });
    try { return Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)}`).get() as { n: number }).n); } finally { db.close(); } };
  const notes = join(folder, 'MEMORY.md'), outside = join(fixture.info.dataDir, 'c1-held-notes.md');
  // row 4 holds messages.db's log during the forget too (so the kill lands before its notebook step), and lets go before the start
  reader = new DatabaseSync(join(fixture.info.dataDir, heldFile === 'MEMORY.md' ? 'messages.db' : heldFile));
  reader.exec('BEGIN'); reader.prepare('SELECT count(*) AS n FROM sqlite_schema').get();
  writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['umber toggles'] } }]));
  const before = results().length;
  const sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
  let milestone = false;
  for (const until = Date.now() + 15000; !milestone && Date.now() < until;) { milestone = owed() > 0; if (!milestone) await new Promise(resolve => setTimeout(resolve, 10)); }
  { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
  // setup: the engine reached the tool route
  expect(results().slice(before).map(entry => entry.error).filter(Boolean), 'C1-KILL-HELD setup: the engine reached the tool route').toEqual([]);
  // row 4's cause: the notes file is a link (workspace.ts refuses to change one), its lines kept outside
  if (heldFile === 'MEMORY.md') { reader.exec('ROLLBACK'); reader.close(); reader = undefined; writeFileSync(outside, readFileSync(notes, 'utf8')); rmSync(notes); symlinkSync(outside, notes); }
  const start = await startWithSwitch(on).then(() => 'started', (error: unknown) => {
    const log = restartLog(error);
    return log.includes('MEMORY_CORE_NEEDS_SWITCH') ? 'MEMORY_CORE_NEEDS_SWITCH' : log.includes('MEMORY_FORGET_UNFINISHED') && log.includes(busy) ? `MEMORY_FORGET_UNFINISHED ${busy}` : 'other';
  });
  // Opus r6 F2: messages.db always holds the kept chat line (ADDENDUM 2 item 1), so only the log is judged: with its reader still held the
  // scrub cannot finish and an older frame of the log still holds the words beside the kept chat. A setup check only (Opus r7): the frames
  // found are mostly older frames of the kept chat's own page; the privacy assertion is words:[] once the reader lets go
  const held = { owed: owed() > 0, words: heldFile === 'messages.db' ? copiesBesideKeptChat('umber toggles').some(place => place.startsWith('messages.db-wal frame')) : null };
  // the held start answers, and a turn of the bot is never served: no prompt reaches the engine (the D2-LOGROW wait)
  let served: boolean | null = null, writers: unknown = null, otherServed: boolean | null = null, retry: unknown = null, retried = false;
  const serve = async (target: typeof bot) => (await probeTurn(target)).result !== undefined;
  if (start === 'started') {
    writeFileSync(join(fixture.info.dataDir, 'memcore-door-plan.json'), '[]');
    served = await serve(bot);
    // B is outside every unfinished call row (the tool forget's row names A only)
    otherServed = await serve(other);
    // the owner's two notebook writers (the editor save, the notes for every team) are refused too: a save would put the words back
    const editorAt = (await api('GET', `/api/bots/${bot.id}/memory`)).body as { revision?: string };
    const editor = await api('PUT', `/api/bots/${bot.id}/memory`, { text: '- The fixture keeps umber toggles in the shed.\n', baseRevision: editorAt.revision ?? 'none' });
    const generalAt = (await api('GET', `/api/bots/${bot.id}/general-notes`)).body as { revision?: string };
    const general = await api('PUT', `/api/bots/${bot.id}/general-notes`, { text: '- The fixture keeps umber toggles in the shed.\n', expectedRevision: generalAt.revision ?? '' });
    writers = { editor: [editor.status, (editor.body as { code?: string }).code ?? null], general: [general.status, (general.body as { code?: string }).code ?? null] };
    if (heldFile === 'MEMORY.md') {
      // call rows only: a log row the running server's own readers keep holds nobody (rev 1 section d)
      const calls = () => { const db = new DatabaseSync(mdb, { readOnly: true }); try { return Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id<>''`).get() as { n: number }).n); } finally { db.close(); } };
      const press = async () => { const answer = await api('POST', '/api/memory/action', { action: 'forget-retry' }); return [answer.status, ((answer.body as { forget?: { bots?: Array<{ id: string; part: string }> } }).forget?.bots ?? null)?.map(entry => [entry.id === bot.id ? 'A' : entry.id, entry.part]) ?? null]; };
      const kept = { answer: await press(), owed: owed() > 0, served: await serve(bot) };
      rmSync(notes); writeFileSync(notes, readFileSync(outside, 'utf8')); retried = true;
      const gone = { answer: await press(), owed: calls(), notebook: readFileSync(notes, 'utf8'), served: await serve(bot) };
      retry = { kept, gone };
    }
  }
  const answered = start === 'started' ? (await api('GET', '/api/bots?messages=0')).status : null;
  if (start === 'started') { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
  if (reader) { reader.exec('ROLLBACK'); reader.close(); reader = undefined; }
  if (heldFile === 'MEMORY.md' && !retried) { rmSync(notes); writeFileSync(notes, readFileSync(outside, 'utf8')); }
  await startWithSwitch(true);
  expect(retry, 'C1-KILL-HELD W-RETRY Try again in the running server').toEqual(heldFile === 'MEMORY.md' ? {
    kept: { answer: [200, [['A', 'notebook']]], owed: true, served: false },
    gone: { answer: [200, []], owed: 0, notebook: '- The fixture keeps jade toggles in the attic.\n', served: true } } : null);
  // A is held unless only the log row is left (messages.db row: nobody held)
  const aHeld = on && heldFile !== 'messages.db';
  expect({ sent, start, answered, otherServed, served, held, writers }, 'C1-KILL-HELD the start while the cause is still there').toEqual({ sent: 202, start: on ? 'started' : 'MEMORY_CORE_NEEDS_SWITCH', answered: on ? 200 : null, otherServed: on ? true : null, served: on ? !aHeld : null, held: { owed: true, words: heldFile === 'messages.db' ? true : null },
    writers: on ? aHeld ? { editor: [409, 'memory_busy'], general: [409, 'memory_busy'] } : { editor: [200, null], general: [200, null] } : null });
  const chat = JSON.stringify((await api('GET', `/api/threads/${bot.threadId}/messages?limit=100`)).body);
  // ADDENDUM 2 item 1: the owner's line is kept as said and recorded for the engine filter; no other byte of messages.db or its log holds the words
  expect({ notebook: readFileSync(join(folder, 'MEMORY.md'), 'utf8'), owed: owed(), words: await copiesOnceLogSettled('umber toggles', bot, said), recorded: await lineRecorded(bot, said), chat: [chat.includes(said), chat.includes('[forgotten]')] }, 'C1-KILL-HELD the start after the reader lets go')
    // a bot nobody holds (messages.db row: only the log row was left) took the owner's editor save above: new words the owner wrote after the
    // forget, which the forget's pass keeps (rev 1 G-P3); every held row refused that save
    .toEqual({ notebook: on && !aHeld ? '- The fixture keeps umber toggles in the shed.\n' : '- The fixture keeps jade toggles in the attic.\n', owed: 0, words: [], recorded: true, chat: [true, false] });
  } finally {
    if (reader) { reader.exec('ROLLBACK'); reader.close(); }
    // a row that failed after the kill leaves no server: start it again for the delete; nothing here hides the row's own failure
    await (async () => { if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await startWithSwitch(true); await api('DELETE', `/api/bots/${bot.id}`); await api('DELETE', `/api/bots/${other.id}`); })().catch(() => undefined);
  }
}, 300000);

}

if (group === 'Recovery') {
// W-UPGRADE-STAR (DESIGN-FORGETSTART-1026 rev 1 rule 1 + table b row 4, witness W-UPGRADE row 2, q1026-fix-unstick1 r5): no path of this build
// writes a `*` (every bot) call row (forgetOne is reached by the tool route only, memory/routes.ts), so the `*` row is a data folder an earlier
// 1.0.26 build left: planted in the stopped server's messages.db (the only planted step), the word in two bots' notebook files, A's file a
// link the pass cannot change. Entry: a real start on that folder, then owner sends on the HTTP route, then Try again on the Settings memory
// route. The start settles the `*` row to (A, digest) only, so B is served and its line is gone, A is held; once A's file is plain again,
// Try again finishes it. Base cfc37d2681: the start's pass throws for A's notebook, the floor holds every bot, the `*` row is kept, B refused.
it('W-UPGRADE-STAR a `*` call row an earlier 1.0.26 build left, with one bot\'s notes file a link: the start narrows it to that bot, the other bot is served and its line is gone, Try again finishes it once the file is plain', async () => {
  for (const spare of ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).filter(entry => entry.name.startsWith('Door fixture ') && !entry.name.startsWith('Door fixture star ')).slice(0, 2))
    expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const a = await make('Door fixture star a', 'no-limits', 'memcoreseen'), b = await make('Door fixture star b', 'no-limits', 'memcoreseen');
  const dir = fixture.info.dataDir, mdb = join(dir, 'messages.db'), word = 'saffron sprockets', hay = foldedView(word).hay;
  const notes = (bot: Bot) => join(dir, 'workspaces', bot.id, 'MEMORY.md'), outside = join(dir, 'star-a-notes.md');
  const rows = () => { const db = new DatabaseSync(mdb, { readOnly: true }); try { return (db.prepare(`SELECT bot_id FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id<>'' ORDER BY bot_id`).all() as Array<{ bot_id: string }>).map(row => row.bot_id === a.id ? 'A' : row.bot_id === b.id ? 'B' : row.bot_id); } finally { db.close(); } };
  const serve = async (target: Bot) => (await probeTurn(target)).result !== undefined;
  try {
    for (const bot of [a, b]) mkdirSync(join(dir, 'workspaces', bot.id), { recursive: true });
    writeFileSync(notes(b), `- The fixture keeps ${word} in the barn.\n- The fixture keeps jade toggles in the attic.\n`);
    writeFileSync(outside, `- The fixture keeps ${word} in the loft.\n- The fixture keeps jade toggles in the attic.\n`);
    rmSync(notes(a), { force: true }); symlinkSync(outside, notes(a));
    { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
    { const db = new DatabaseSync(mdb);
      try { db.exec('PRAGMA busy_timeout=20000');
        putOwed(db, '*', createHash('sha256').update(hay, 'utf8').digest('hex'), hay.length); } finally { db.close(); } }
    expect(rows(), 'W-UPGRADE-STAR setup: the planted `*` row').toEqual(['*']);
    await startWithSwitch(true);
    writeFileSync(join(dir, 'memcore-door-plan.json'), '[]');
    const started = { rows: rows(), b: await serve(b), a: await serve(a), bNotes: readFileSync(notes(b), 'utf8') };
    expect(started, 'W-UPGRADE-STAR the start narrows the `*` row to A').toEqual({ rows: ['A'], b: true, a: false, bNotes: '- The fixture keeps jade toggles in the attic.\n' });
    // SR22 (Sean YES :21626): A's refused send names A and the card's Try again, and the card state names A + notebook; never "Restart"
    const { response: refused } = await probeTurn(a, 2000);
    const told = JSON.stringify(refused.body) + JSON.stringify((await api('GET', `/api/threads/${a.threadId}/messages?limit=100`)).body);
    const card = ((await api('GET', '/api/memory/status')).body as { forget?: { bots?: Array<{ id: string; name: string; part: string }> } }).forget?.bots ?? null;
    expect({ named: told.includes('Door fixture star a is paused until a forget is finished. Open Settings > Memory and choose Try again.'), restart: told.includes('Restart Murage'), card: card?.map(entry => [entry.id === a.id ? 'A' : entry.id, entry.name, entry.part]) ?? null },
      'W-UPGRADE-STAR SR22 the held bot\'s refusal and the card state').toEqual({ named: true, restart: false, card: [['A', 'Door fixture star a', 'notebook']] });
    rmSync(notes(a)); writeFileSync(notes(a), readFileSync(outside, 'utf8'));
    const retry = await api('POST', '/api/memory/action', { action: 'forget-retry' });
    expect({ status: retry.status, rows: rows(), aNotes: readFileSync(notes(a), 'utf8'), a: await serve(a) }, 'W-UPGRADE-STAR Try again')
      .toEqual({ status: 200, rows: [], aNotes: '- The fixture keeps jade toggles in the attic.\n', a: true });
  } finally {
    await (async () => { if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await startWithSwitch(true); for (const bot of [a, b]) await api('DELETE', `/api/bots/${bot.id}`); })().catch(() => undefined);
  }
}, 300000);

// r49 W-R2-SETTINGS (DESIGN-FORGETFLUX-1026 section 6): the owner's Settings forget by phrase (POST /api/memory/action notes-forget, settings.ts
// -> forgetPhraseStopped) while the owner Flux turn is held open. The note leaves Settings and the core file, the stored result counts it,
// and the model can still finish the same reply.
it('W-R2-SETTINGS a Settings phrase forget keeps the open owner Flux turn, removes the note and stores the result', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture settings held', 'no-limits', 'memcoreflux'), file = (name: string) => join(fixture.info.dataDir, name);
  const saved = (await fluxSave(bot, 'sable thimbles', 'door-settings-held'))?.status;
  for (const name of ['memcoreflux-model-open', 'memcoreflux-model.waiting']) rmSync(file(name), { force: true });
  writeFileSync(file('memcore-door-plan.json'), JSON.stringify([{ ...askTool('memory_search', { query: 'sable' })[0], wait: true }]));
  const start = fluxSent().length;
  const held = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: 'Held settings turn.' })).status;
  try {
    await expect.poll(() => existsSync(file('memcoreflux-model.waiting')), { timeout: 60000 }).toBe(true);
    const storedBefore = newestForget(), before = await shownOf(bot);
    const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'sable thimbles', idempotencyKey: `${Date.now()}-door-settings-held` });
    const after = ((await api('POST', '/api/memory/action', { action: 'notes-list', botId: bot.id })).body.notes ?? []).map((note: any) => String(note.text));
    const now = await shownOf(bot), busy = (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
    expect({ unsettled, saved, held, answer: [forgot.status, forgot.body.notes ?? null, String(forgot.body.error ?? '').split(':')[0] || null], after, inFile: coreBytes().includes('sable thimbles'), stored: newestForget(),
      changed: JSON.stringify(newestForget()) !== JSON.stringify(storedBefore), stopped: now.split('Stopped by you').length > before.split('Stopped by you').length, busy })
      .toEqual({ unsettled: 0, saved: 200, held: 202, answer: [200, 1, null], after: [], inFile: false, stored: [[1, 1, 0]], changed: true, stopped: false, busy: true });
    writeFileSync(file('memcoreflux-model-open'), '1');
    await expect.poll(async () => (await shownOf(bot)).split('Flux door reply.').length - now.split('Flux door reply.').length, { timeout: 60000 }).toBe(1);
    await expect.poll(async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy, { timeout: 60000 }).toBe(false);
    const requests = fluxSent().slice(start);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.sent).toContain("sable thimbles");
    const finish = JSON.parse(requests[1]!.sent);
    expect(requests[1]!.sent).not.toContain("sable thimbles");
    expect(finish.messages.map((m: {role:string}) => m.role)).toEqual(["user"]);
    expect(requests[1]!.sent).not.toContain("Held settings turn.");
    expect(finish.tools).toBeUndefined();
    expect(finish.metadata?.flux_memory).toBeUndefined();
    // W8 (DESIGN-FENCEPOST-1216 D, MC63 cl-fencepost1): the fence adds no interrupt of its own: the owner's chat keeps every line it had, and
    // the next turn's engine input carries none of the forgotten words. The Settings forget no longer stops this owner's own direct turn
    // (FORGET-DIRECTSTOP, MAIN-RULING :32618), so the kept turn answers above instead of a Stop notice.
    const ownerLines = (shown: string) => (JSON.parse(shown).messages as any[]).filter(row => row.role === 'user').map(row => String(row.text));
    const next = await fluxTurn(bot, bot.threadId, 'Next settings turn.');
    rmSync(file('memcoreflux-model-open'), { force: true });
    expect({ chat: ownerLines(await shownOf(bot)), input: next.length > 0 && next.some(request => request.sent.includes('Next settings turn.')), forgottenInInput: next.some(request => request.sent.includes('sable thimbles')) }, 'W8 the chat and the next input')
      .toEqual({ chat: [...ownerLines(before), 'Next settings turn.'], input: true, forgottenInInput: false });
  } finally { writeFileSync(file('memcoreflux-model-open'), '1'); }
}, 300000);

// r50 W-R2-ONE-STOP (ASTRA :14233/:14332, FABLE :14286/:14333; DESIGN-FORGETFLUX-1026 R2, section 3): a turn whose close a forget's first round
// confirmed but which is still listed (its send has not handed the turn id back, so the run stays dispatching) is never asked to stop a second
// time by round two: the forget waits again and refuses with 409 MEMORY_FORGET_TURN_RUNNING, nothing deleted. Entry: the owner's Settings forget
// by phrase (POST /api/memory/action notes-forget -> settings.ts -> forgetPhraseStopped -> stopBotEverywhere). The engine writes down every Stop
// it is asked for. RED on base 175a21854e (round two stops it again: 2) and with index.ts `if (done?.has(run.generation)) continue;` deleted.
it('W-R2-ONE-STOP a forget never asks the engine to stop a second time a turn whose close it already confirmed while that turn still hands back its send', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture one stop', 'no-limits', 'memcorelinger'), file = (name: string) => join(fixture.info.dataDir, name);
  const gate = file('memcorelinger-gate'), asked = file('memcorelinger-interrupts');
  for (const name of [gate, `${gate}.waiting`, asked]) rmSync(name, { force: true });
  const stopsAsked = () => existsSync(asked) ? readFileSync(asked, 'utf8').split('\n').filter(line => line === bot.threadId).length : 0;
  const held = (await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ threadId: bot.threadId, text: 'Held one-stop turn.' }),
  })).status;
  try {
    await expect.poll(() => existsSync(`${gate}.waiting`), { timeout: 60000 }).toBe(true);
    const forgot = await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'onyx thimbles', idempotencyKey: `${Date.now()}-door-one-stop` });
    expect({ held, answer: [forgot.status, String(forgot.body.error ?? '').split(':')[0] || null], stops: stopsAsked() })
      .toEqual({ held: 202, answer: [409, 'MEMORY_FORGET_TURN_RUNNING'], stops: 1 });
  } finally { writeFileSync(gate, '1'); }
  // the send hands back once the gate opens: the stopped turn ends and the bot is idle (its delete after the row then succeeds). The hand-back
  // of a turn stopped while dispatching asks the engine once more by itself (the Stop path, not the forget), so the count is read above
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
  expect(await busy()).toBe(false);
}, 300000);

// r52 (MAIN-RULING :14626): S4-SETTINGS-NOPROOF :349 (the find turn after the refused forget got no engine result in 60 s) and S6-STEER-OPEN
// :573 (forgot 409) failed together in about 1 of 3 full runs. Cause, in this file's fixture engine: the stopped held turn wakes when the row
// creates its hold file and its last step dropped the chat's engine entry by thread; when the row's next line had already started its turn
// there (inside the engine's 25 ms before it answers), that turn's entry was the one dropped: it never answered, its run stayed open, and
// S6's Settings forget then found that run on the no-proof engine (409). Here the window is made, not raced: the engine answers 3 s after it
// takes a turn (memcoreslownoproof), the next line is sent, and the stopped turn is released 1 s later. Entry: the routes of S4-SETTINGS-NOPROOF.
// It runs last (before W-CLEANUP-BOTS): placed after S4-SETTINGS-NOPROOF, the room rows after it got no memory mount in 2 of 2 full runs.
it('W-NEXT-AFTER-HOLD after a refused Settings forget, the next line of the chat is answered even when the stopped held turn wakes while it runs', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const bot = await make('Door fixture next after hold', 'no-limits', 'memcoreslownoproof');
  const plan = join(fixture.info.dataDir, 'memcore-door-plan.json'), hold = `door-next-after-hold-${Date.now()}`;
  const busy = async () => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  try {
    writeFileSync(plan, JSON.stringify([{ say: 'Held fixture reply.' }, { hold }]));
    let before = results().length;
    const sentA = (await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ threadId: bot.threadId, text: `Door turn ${++turn}.` }),
    })).status;
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
    const forgot = (await api('POST', '/api/memory/action', { action: 'notes-forget', phrase: 'jade thimbles', idempotencyKey: `${Date.now()}-door-next-after-hold` })).status;
    for (const until = Date.now() + 30000; await busy() && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
    const idle = !await busy();
    writeFileSync(plan, '[]');
    before = results().length;
    const sentB = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    // B has taken the engine and waits its 3 s; A's hold loop looks every 50 ms, so A wakes inside B's wait
    await new Promise(resolve => setTimeout(resolve, 1000));
    writeFileSync(join(fixture.info.dataDir, hold), '');
    expect({ sentA, forgot, idle, sentB }, 'W-NEXT-AFTER-HOLD setup').toEqual({ sentA: 202, forgot: 409, idle: true, sentB: 202 });
    await expect.poll(() => results().length, { timeout: 60000 }).toBe(before + 1);
  } finally {
    writeFileSync(join(fixture.info.dataDir, hold), '');
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);
}

if (group === 'StepBack') {
// ASTRA :14933 / FABLE :14934 High (q1026-memint 29183783c4): the step back to 1.0.24 (memory-downgrade --to 14) must not export a note whose
// words forget is still owed (forget_owed, written at forget-one.ts step 2 before the core delete at step 3); the late sweep that covered this
// window went with dev/1026's late_forget. Fail closed (q1026-memint-r41 DECISIONS D1): while a forget is owed the step back stops and keeps
// the core file; the next 1.0.25 start finishes the forget (finishOwedForgets), and then the step back exports what is left.
// Entry: the shipped tool route of a started server (a real owner turn's memory_forget {words}), a real SIGKILL, then the recovery command.
// The crash point is held open, not guessed: a second connection holds the core file's write lock (step 3 answers left "notes") and a third
// holds a read on messages.db (step 4's log scrub waits up to 5 s); the kill fires when the call row is seen. Base b9f905eb41: the step back
// exports the note (its from-1.0.25.md holds the words) and removes the core file. Runs after every row that needs the core file.
it('W-STEPBACK-OWED a words forget killed before it finished, then memory-downgrade --to 14: the step back stops with the core file kept and exports nothing; after one start it exports the rest without the words', async () => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture stepback owed');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture stepback owed', 'no-limits', 'memcoreseen');
  const dir = fixture.info.dataDir, mdb = join(dir, 'messages.db');
  const [saved] = await run(bot, [save('The fixture keeps vermilion gaskets in the loft.', `${Date.now()}-door-stepback-owed-a`), save('The fixture keeps slate gaskets in the cellar.', `${Date.now()}-door-stepback-owed-b`)]);
  // the core file where this build keeps it (memcore.db since MAIN-RULING :12105; memcore/index.sqlite on the base)
  const coreFile = () => ['memcore.db', join('memcore', 'index.sqlite')].map(name => join(dir, name)).find(file => existsSync(file));
  const owed = () => { const db = new DatabaseSync(mdb, { readOnly: true });
    try { return Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)}`).get() as { n: number }).n); } finally { db.close(); } };
  const live = () => { if (!coreFile()) return -1; const db = new DatabaseSync(coreFile()!, { readOnly: true }); try { return Number((db.prepare("SELECT count(*) AS n FROM notes WHERE instr(text,'vermilion')>0").get() as { n: number }).n); } finally { db.close(); } };
  const exported = () => { const file = join(dir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md'); return existsSync(file) ? readFileSync(file, 'utf8') : ''; };
  const stepBack = () => installationRecoveryCommand(['memory-downgrade', '--data-dir', dir, '--to', '14']).then(done => (done as { operation?: string }).operation, (error: Error) => `refused: ${(error as Error & { code?: string }).code ?? error.message}`);
  const core = new DatabaseSync(coreFile()!), reader = new DatabaseSync(mdb);
  let sent = 0, milestone = false;
  try {
  try {
    core.exec('BEGIN IMMEDIATE');
    reader.exec('BEGIN'); reader.prepare('SELECT count(*) AS n FROM sqlite_schema').get();
    writeFileSync(join(dir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['vermilion gaskets'] } }]));
    sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    for (const until = Date.now() + 15000; !milestone && Date.now() < until;) { milestone = owed() > 0; if (!milestone) await new Promise(resolve => setTimeout(resolve, 10)); }
    { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
  } finally { if (core.isTransaction) core.exec('ROLLBACK'); core.close(); if (reader.isTransaction) reader.exec('ROLLBACK'); reader.close(); }
  expect({ saved: saved?.status, sent, milestone, owed: owed() > 0, live: live() }, 'W-STEPBACK-OWED the crash state').toEqual({ saved: 200, sent: 202, milestone: true, owed: true, live: 1 });
  // a refused step back changes nothing: no step_back_begun mark in the core file, no notebook pointer, the call row kept for the start
  const begun = () => { if (!coreFile()) return false; const db = new DatabaseSync(coreFile()!, { readOnly: true }); try { return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='step_back_begun'").get()); } finally { db.close(); } };
  const pointer = () => { const file = join(dir, 'workspaces', bot.id, 'MEMORY.md'); return existsSync(file) && readFileSync(file, 'utf8').includes('from-1.0.25.md'); };
  const first = await stepBack(), firstOut = { operation: first, core: coreFile() !== undefined, exported: exported().includes('vermilion'), begun: begun(), pointer: pointer(), owed: owed() > 0 };
  await startWithSwitch(true);
  const after = { owed: owed(), live: live() };
  { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; }
  const second = await stepBack(), text = exported();
  expect({ firstOut, after, second, core: coreFile() !== undefined, exported: [text.includes('vermilion'), text.includes('slate gaskets')] })
    .toEqual({ firstOut: { operation: 'refused: MEMORY_FORGET_UNFINISHED', core: true, exported: false, begun: false, pointer: false, owed: true }, after: { owed: 0, live: 0 }, second: 'memory-step-back', core: false, exported: [false, true] });
  } finally {
    if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await startWithSwitch(true);
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

// ASTRA :14973 High (q1026-memint f17b8671ba), MAIN-RULING :14984: a words forget whose core delete FAILS without a crash (step 3 answers
// left "notes") deleted its call row anyway (forget-one.ts step 6), so the debt check at step-back.ts:89 saw nothing and the step back
// exported the forgotten note to 1.0.24. Fixed: the call row is deleted only once the core delete is confirmed; while it is owed the step
// back refuses with the core file kept, and the next start finishes the forget. A note the owner saves with the same words after that is
// exported and survives the start's finish (design N1: finishOwedForgets and memcore/step-back.ts both cut at the phrase's last forget).
// Entry: the shipped tool route of a started server (a real owner turn's memory_forget {words}) while a second connection holds the core
// file's write lock (step 3 fails, nothing crashes), then the recovery command, a start, the recovery command again.
// The forget is over when a second owner turn of the bot answers: its start waits at the forget gate (forget-one.ts forgetGateWait); the
// lock is held until then. Base f17b8671ba and 85a81bc239: no call row is left after the failed forget (and on f17b8671ba the step back
// exports the forgotten note).
// W-LIVE-NOTES (DESIGN-FORGETSTART-1026 rev 1 rule 3, MAIN-RULING :21288 Q1, q1026-fix-unstick1 r5): the kept call row now also HOLDS its bot at
// once: after the lock lets go, the bot's next owner turn never reaches the engine (no prompt is built, so the note the forget failed to delete
// is never handed to it) and the owner cannot save the words back meanwhile. Base cfc37d2681: forget-one.ts step 6 keeps the row but leaves
// the gate open, so that turn is served (its memory_search answers 200). The owner's new note is saved after a start finished the forget.
it('W-FORGET-LEFT-OWED a words forget whose core delete failed keeps its call row and holds its bot (W-LIVE-NOTES): memory-downgrade --to 14 refuses and exports nothing; after one start the forget is finished and a note saved after it is exported', async () => {
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture forget left owed');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture forget left owed', 'no-limits', 'memcoreseen');
  const dir = fixture.info.dataDir, mdb = join(dir, 'messages.db');
  const [saved] = await run(bot, [save('The fixture keeps cobalt gaskets in the loft.', `${Date.now()}-door-left-owed-a`), save('The fixture keeps umber gaskets in the cellar.', `${Date.now()}-door-left-owed-b`)]);
  const coreFile = () => ['memcore.db', join('memcore', 'index.sqlite')].map(name => join(dir, name)).find(file => existsSync(file));
  const read = <T>(file: string, query: (db: DatabaseSync) => T) => { const db = new DatabaseSync(file, { readOnly: true }); try { return query(db); } finally { db.close(); } };
  /** this bot's call rows (not the log row) */
  const calls = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const phrases = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, 'forgotten_phrases')} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const live = () => coreFile() ? read(coreFile()!, db => Number((db.prepare("SELECT count(*) AS n FROM notes WHERE instr(text,'cobalt gaskets')>0 AND archived=0").get() as { n: number }).n)) : -1;
  const begun = () => coreFile() ? read(coreFile()!, db => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='step_back_begun'").get())) : false;
  const exported = () => { const file = join(dir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md'); return existsSync(file) ? readFileSync(file, 'utf8') : ''; };
  const stepBack = () => installationRecoveryCommand(['memory-downgrade', '--data-dir', dir, '--to', '14']).then(done => (done as { operation?: string }).operation, (error: Error) => `refused: ${(error as Error & { code?: string }).code ?? error.message}`);
  const stop = async () => { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; };
  try {
    const core = new DatabaseSync(coreFile()!);
    let sent = 0, started = false, answered = false, probe: Call | undefined;
    try {
      core.exec('BEGIN IMMEDIATE');
      const before = results().length;
      writeFileSync(join(dir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['cobalt gaskets'] } }]));
      sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
      // step 2 committed (the phrase row), and the asking turn's own line is in (its answer is a bare 409: the forget's Stop sealed it)
      for (const until = Date.now() + 60000; !(started && answered) && Date.now() < until;) { started = phrases() > 0; answered = results().length > before; if (!(started && answered)) await new Promise(resolve => setTimeout(resolve, 50)); }
      // the forget is over before the lock lets go (a status without `forget` waits the full minute; the forget ended long before)
      await forgetEnded(bot);
    } finally { if (core.isTransaction) core.exec('ROLLBACK'); core.close(); }
    // the bot's next owner turn, with the lock gone: held, so no prompt reaches the engine (base: served, the probe answers)
    writeFileSync(join(dir, 'memcore-door-plan.json'), JSON.stringify([find('umber gaskets')]));
    const { result } = await probeTurn(bot);
    probe = result?.calls[0];
    writeFileSync(join(dir, 'memcore-door-plan.json'), '[]');
    const afterForget = { sent, started, answered, served: result !== undefined, probe: probe?.status ?? null, calls: calls(), live: live() };
    expect(afterForget, 'W-FORGET-LEFT-OWED W-LIVE-NOTES the failed forget keeps its call row and holds its bot').toEqual({ sent: 202, started: true, answered: true, served: false, probe: null, calls: 1, live: 1 });
    await stop();
    const first = await stepBack(), refused = { operation: first, core: coreFile() !== undefined, begun: begun(), exported: exported().includes('cobalt'), calls: calls() };
    await startWithSwitch(true);
    const finished = { calls: calls(), live: live() };
    // the owner keeps the words again once the forget is finished: a new note, saved later (design N1), which the step back exports
    await new Promise(resolve => setTimeout(resolve, 5));
    const [again] = await run(bot, [save('Again: the fixture keeps cobalt gaskets in the attic.', `${Date.now()}-door-left-owed-c`)]);
    await stop();
    const second = await stepBack(), text = exported();
    expect({ saved: saved?.status, refused, finished, again: again?.status, second, core: coreFile() !== undefined, exported: { forgotten: text.includes('in the loft'), kept: text.includes('umber gaskets'), again: text.includes('in the attic') } }, 'W-FORGET-LEFT-OWED step back, start, step back')
      .toEqual({ saved: 200, refused: { operation: 'refused: MEMORY_FORGET_UNFINISHED', core: true, begun: false, exported: false, calls: 1 }, finished: { calls: 0, live: 0 }, again: 200, second: 'memory-step-back', core: false, exported: { forgotten: false, kept: true, again: true } });
  } finally {
    if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await startWithSwitch(true);
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

// MAIN-RULING :14984 "step-back checks the note itself" (ASTRA pre-check r44: NOTECHECK had no RED receipt). After the step 6 fix no path
// of this build leaves a forgotten note live with no call row, so the trigger is a data folder an earlier 1.0.26 build (f17b8671ba and
// before) left: its step 6 deleted the call rows although the core delete failed. Entry: the shipped tool route of a started server
// (memory_forget {words}, core write lock held, step 3 left "notes"), then the ONE statement that earlier step 6 ran (DELETE FROM forget_owed
// for the bot's call rows; the only planted step), a real start, then the recovery command. NOTECHECK (step-back.ts note check deleted):
// from-1.0.25.md holds the forgotten note.
it('W-STEPBACK-NOTECHECK a data folder whose failed forget lost its call row (earlier 1.0.26 build), then memory-downgrade --to 14: the forgotten note is not exported, the other note is', async () => {
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture stepback notecheck');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture stepback notecheck', 'no-limits', 'memcoreseen');
  const dir = fixture.info.dataDir, mdb = join(dir, 'messages.db');
  const [saved] = await run(bot, [save('The fixture keeps teal gaskets in the loft.', `${Date.now()}-door-notecheck-a`), save('The fixture keeps ochre gaskets in the cellar.', `${Date.now()}-door-notecheck-b`)]);
  const coreFile = () => ['memcore.db', join('memcore', 'index.sqlite')].map(name => join(dir, name)).find(file => existsSync(file));
  const read = <T>(file: string, query: (db: DatabaseSync) => T) => { const db = new DatabaseSync(file, { readOnly: true }); try { return query(db); } finally { db.close(); } };
  const calls = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const phrases = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, 'forgotten_phrases')} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const live = () => coreFile() ? read(coreFile()!, db => Number((db.prepare("SELECT count(*) AS n FROM notes WHERE instr(text,'teal gaskets')>0 AND archived=0").get() as { n: number }).n)) : -1;
  const exported = () => { const file = join(dir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md'); return existsSync(file) ? readFileSync(file, 'utf8') : ''; };
  const stop = async () => { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; };
  try {
    const core = new DatabaseSync(coreFile()!);
    let started = false, answered = false, probe = '';
    try {
      core.exec('BEGIN IMMEDIATE');
      const before = results().length;
      writeFileSync(join(dir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['teal gaskets'] } }]));
      expect((await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status).toBe(202);
      for (const until = Date.now() + 60000; !(started && answered) && Date.now() < until;) { started = phrases() > 0; answered = results().length > before; if (!(started && answered)) await new Promise(resolve => setTimeout(resolve, 50)); }
      probe = await forgetEnded(bot);
    } finally { if (core.isTransaction) core.exec('ROLLBACK'); core.close(); }
    await stop();
    // the earlier build's step 6 (the planted step): its call rows deleted although step 3 left "notes"
    { const db = new DatabaseSync(mdb); try { deleteOwed(db, 'bot_id=?', bot.id); } finally { db.close(); } }
    await startWithSwitch(true); await stop();
    const state = { saved: saved?.status, started, answered, probe, calls: calls(), live: live() };
    const done = await installationRecoveryCommand(['memory-downgrade', '--data-dir', dir, '--to', '14']).then(result => (result as { operation?: string }).operation, (error: Error) => `refused: ${(error as Error & { code?: string }).code ?? error.message}`);
    const text = exported();
    expect({ state, done, exported: { forgotten: text.includes('teal gaskets'), kept: text.includes('ochre gaskets') } }, 'W-STEPBACK-NOTECHECK')
      .toEqual({ state: { saved: 200, started: true, answered: true, probe: 'held', calls: 0, live: 1 }, done: 'memory-step-back', exported: { forgotten: false, kept: true } });
  } finally {
    if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await startWithSwitch(true);
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

// Astra pre-check r44 / OPUS :15041, QUESTION :15037: the start's finish (forget-one.ts finishOwedForgets) and the step back
// (memcore/step-back.ts) cut at the phrase's last forget time. With the server's clock set back between a save and a words forget whose core
// delete failed, the note saved BEFORE the forget carries a later time than the forget: the start skipped it, cleared the call row, and
// memory-downgrade --to 14 exported it (MAIN-RULING :14950/:14984). Fixed: the forget time is no earlier than the newest note of the reach.
// Entry: the shipped tool routes of a started server (memory_save with the server clock 120 s ahead, then memory_forget {words} on the real
// clock with the core write lock held), SIGKILL, a real start, the recovery command. Base bde9e68170: after the start the note is live and the
// step back exports it.
it('W-FORGET-CLOCK-BACK a note saved while the clock ran ahead, then a words forget whose core delete failed: the next start deletes it and memory-downgrade --to 14 does not export it', async () => {
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture forget clock back');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture forget clock back', 'no-limits', 'memcoreseen');
  const dir = fixture.info.dataDir, mdb = join(dir, 'messages.db'), ahead = join(dir, 'clock-ahead');
  const coreFile = () => ['memcore.db', join('memcore', 'index.sqlite')].map(name => join(dir, name)).find(file => existsSync(file));
  const read = <T>(file: string, query: (db: DatabaseSync) => T) => { const db = new DatabaseSync(file, { readOnly: true }); try { return query(db); } finally { db.close(); } };
  const calls = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const phrases = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, 'forgotten_phrases')} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const live = () => coreFile() ? read(coreFile()!, db => Number((db.prepare("SELECT count(*) AS n FROM notes WHERE instr(text,'russet gaskets')>0 AND archived=0").get() as { n: number }).n)) : -1;
  const noteAt = () => coreFile() ? read(coreFile()!, db => Number((db.prepare("SELECT max(at) AS at FROM notes WHERE instr(text,'russet gaskets')>0").get() as { at: number | null }).at ?? 0)) : 0;
  const exported = () => { const file = join(dir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md'); return existsSync(file) ? readFileSync(file, 'utf8') : ''; };
  const stepBack = () => installationRecoveryCommand(['memory-downgrade', '--data-dir', dir, '--to', '14']).then(done => (done as { operation?: string }).operation, (error: Error) => `refused: ${(error as Error & { code?: string }).code ?? error.message}`);
  const stop = async () => { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; };
  try {
    // the server's clock 120 s ahead for the saves, then set back to the real clock (the fixture's interval reads the file every 20 ms)
    writeFileSync(ahead, '120000'); await new Promise(resolve => setTimeout(resolve, 300));
    const [saved, other] = await run(bot, [save('The fixture keeps russet gaskets in the loft.', `${Date.now()}-door-clock-a`), save('The fixture keeps sepia gaskets in the cellar.', `${Date.now()}-door-clock-b`)]);
    rmSync(ahead, { force: true }); await new Promise(resolve => setTimeout(resolve, 300));
    const forgotReal = Date.now(), core = new DatabaseSync(coreFile()!);
    let sent = 0, started = false, answered = false, probe = '';
    try {
      core.exec('BEGIN IMMEDIATE');
      const before = results().length;
      writeFileSync(join(dir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['russet gaskets'] } }]));
      sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
      for (const until = Date.now() + 60000; !(started && answered) && Date.now() < until;) { started = phrases() > 0; answered = results().length > before; if (!(started && answered)) await new Promise(resolve => setTimeout(resolve, 50)); }
      probe = await forgetEnded(bot);
    } finally { if (core.isTransaction) core.exec('ROLLBACK'); core.close(); }
    // setup: the pre-forget note carries a time after the forget's real time; the failed core delete left it live with its call row
    expect({ saved: saved?.status, other: other?.status, ahead: noteAt() > forgotReal + 60000, sent, started, answered, probe, calls: calls(), live: live() }, 'W-FORGET-CLOCK-BACK setup')
      .toEqual({ saved: 200, other: 200, ahead: true, sent: 202, started: true, answered: true, probe: 'held', calls: 1, live: 1 });
    await stop();
    await startWithSwitch(true);
    const finished = { calls: calls(), live: live() };
    await stop();
    const done = await stepBack(), text = exported();
    expect({ finished, done, exported: { forgotten: text.includes('russet gaskets'), kept: text.includes('sepia gaskets') } }, 'W-FORGET-CLOCK-BACK start, step back')
      .toEqual({ finished: { calls: 0, live: 0 }, done: 'memory-step-back', exported: { forgotten: false, kept: true } });
  } finally {
    rmSync(ahead, { force: true });
    if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await startWithSwitch(true);
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

it('ESC-STEP a words Forget keeps the complete path note on step back to 1.0.24', async () => {
  await upgradeFolder();
  const bot = await make('Folder note', 'no-limits', 'memcoreseen');
  const text = 'Keep the paper list in C:\\Users' + '\\randy.';
  const [saved] = await run(bot, [save(text, 'folder-note')]);
  expect(saved?.status).toBe(200);
  const [forgot] = await run(bot, [{ route: FORGET, body: { words: ['Andy'] } }]);
  expect(forgot?.status).toBe(200);
  expect(await forgetEnded(bot)).toBe('open');
  const dir = fixture.info.dataDir, file = join(dir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md');
  await fixture.stop();
  try {
    expect(await installationRecoveryCommand(['memory-downgrade', '--data-dir', dir, '--to', '14'])).toMatchObject({ operation: 'memory-step-back' });
    expect(existsSync(file) ? readFileSync(file, 'utf8') : '').toContain(text);
  } finally { await startWithSwitch(true); }
}, 120000);

it('ESC-LEFT an ambiguous message stays intact and a words Forget names the unfinished place', async () => {
  const bot = await make('Folder name', 'no-limits', 'memcoreseen');
  await run(bot, [], undefined, 'Please check notes\\rAndy');
  const [forgot] = await run(bot, [{ route: FORGET, body: { words: ['Andy'] } }]);
  expect(forgot?.status).toBe(200);
  // counted: the line is kept from every bot as a match is, though its words could not be taken out
  expect(forgot?.result).toMatchObject({ messages: 1, left: expect.arrayContaining(['messages']), note: expect.stringMatching(/^Not finished: .*messages/) });
}, 120000);

// Astra pre-check r45 (BLOCK on 372d90b9a2): a cut taken from the newest note's time stays in the future after one note was saved with the
// clock ahead, so a note the owner saves with the forgotten words AFTER a forget that succeeded was held back by memory-downgrade --to 14 and
// lost with the core file. Fixed: the cut is the core's note seq (no clock). The step back resets every cut once its core file is gone, as a
// re-upgraded core numbers its notes from 1: the kept note is exported again by a second step back. Entry: the tool routes of a started
// server (saves with the server clock 120 s ahead, a words forget on the real clock, a save after it), SIGKILL, the recovery command, a real
// start (re-upgrade), the recovery command. Base ef3e0fb426 (cut = newest note time): the first step back holds the kept note back.
it('W-FORGET-CLOCK-AHEAD-KEPT a note saved after a finished words forget, with an earlier note stamped ahead: memory-downgrade --to 14 exports it, and again after a re-upgrade', async () => {
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture forget clock kept');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture forget clock kept', 'no-limits', 'memcoreseen');
  const dir = fixture.info.dataDir, mdb = join(dir, 'messages.db'), ahead = join(dir, 'clock-ahead');
  const coreFile = () => ['memcore.db', join('memcore', 'index.sqlite')].map(name => join(dir, name)).find(file => existsSync(file));
  const read = <T>(file: string, query: (db: DatabaseSync) => T) => { const db = new DatabaseSync(file, { readOnly: true }); try { return query(db); } finally { db.close(); } };
  const calls = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const phrases = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, 'forgotten_phrases')} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const live = (words: string) => coreFile() ? read(coreFile()!, db => Number((db.prepare("SELECT count(*) AS n FROM notes WHERE instr(text,?)>0 AND archived=0 AND bot=?").get(words, bot.id) as { n: number }).n)) : -1;
  const stamped = () => coreFile() ? read(coreFile()!, db => Number((db.prepare("SELECT max(at) AS at FROM notes WHERE bot=?").get(bot.id) as { at: number | null }).at ?? 0)) : 0;
  const exported = () => { const file = join(dir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md'); return existsSync(file) ? readFileSync(file, 'utf8') : ''; };
  const stepBack = () => installationRecoveryCommand(['memory-downgrade', '--data-dir', dir, '--to', '14']).then(done => (done as { operation?: string }).operation, (error: Error) => `refused: ${(error as Error & { code?: string }).code ?? error.message}`);
  const stop = async () => { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; };
  const seen = (text: string) => ({ forgotten: text.includes('in the loft'), kept: text.includes('in the attic'), other: text.includes('sepia gaskets') });
  try {
    writeFileSync(ahead, '120000'); await new Promise(resolve => setTimeout(resolve, 300));
    const [saved, other] = await run(bot, [save('The fixture keeps khaki gaskets in the loft.', `${Date.now()}-door-kept-a`), save('The fixture keeps sepia gaskets in the cellar.', `${Date.now()}-door-kept-b`)]);
    rmSync(ahead, { force: true }); await new Promise(resolve => setTimeout(resolve, 300));
    const forgotReal = Date.now(), before = results().length;
    writeFileSync(join(dir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['khaki gaskets'] } }]));
    const sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    let started = false, answered = false;
    for (const until = Date.now() + 60000; !(started && answered) && Date.now() < until;) { started = phrases() > 0; answered = results().length > before; if (!(started && answered)) await new Promise(resolve => setTimeout(resolve, 50)); }
    // the forget is over once a second owner turn of the bot answers (forget-one.ts forgetGateWait); then the owner keeps the words again
    const [probe] = await run(bot, [find('sepia gaskets')]);
    const [again] = await run(bot, [save('Again: the fixture keeps khaki gaskets in the attic.', `${Date.now()}-door-kept-c`)]);
    expect({ saved: saved?.status, other: other?.status, ahead: stamped() > forgotReal + 60000, sent, started, answered, probe: probe?.status, again: again?.status, calls: calls(), forgotten: live('in the loft'), kept: live('in the attic') }, 'W-FORGET-CLOCK-AHEAD-KEPT setup')
      .toEqual({ saved: 200, other: 200, ahead: true, sent: 202, started: true, answered: true, probe: 200, again: 200, calls: 0, forgotten: 0, kept: 1 });
    await stop();
    const first = await stepBack(), one = seen(exported());
    await startWithSwitch(true);
    const back = live('in the attic');
    await stop();
    const second = await stepBack(), two = seen(exported());
    expect({ first, one, back, second, two }, 'W-FORGET-CLOCK-AHEAD-KEPT step back, re-upgrade, step back')
      .toEqual({ first: 'memory-step-back', one: { forgotten: false, kept: true, other: true }, back: 1, second: 'memory-step-back', two: { forgotten: false, kept: true, other: true } });
  } finally {
    rmSync(ahead, { force: true });
    if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await startWithSwitch(true);
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

// Astra :15076 / Fable :15077 (r45 tip 7f3234b624): the step back reset the words-forget cuts in messages.db only AFTER it removed the core
// file. A reset write that fails there (messages.db busy past its 5 s wait, a full disk; a crash at the same point leaves the same state) left the old cuts with
// the core gone, a re-run returned early (no core file), and the re-upgraded core numbers its notes from 1: the note the owner kept after a
// finished forget got a seq under the old cut and the next memory-downgrade --to 14 held it back and removed the only copy. Fixed: the cuts go
// back to 0 in the bring-over that makes each new core file (re-upgrade.ts resetForgetCuts), before its state row commits; the step back no
// longer writes them. Entry: the tool routes of a started server (saves, a words forget, a save after it), SIGKILL, the recovery command while
// every write to forgotten_phrases fails (a trigger the fixture adds and drops: only that one write fails, as the finding names; a lock on
// messages.db would also stop the step back's own earlier write of the excluded chats, which other rows of this file leave flagged), the recovery
// command again, a real start (re-upgrade), the recovery command. Base 7f3234b624: the second export lacks the kept note.
it('W-STEPBACK-RESET-CRASH a step back whose messages.db is locked once its core file is gone: the note kept after a finished forget survives the re-upgrade and the next memory-downgrade --to 14', async () => {
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture forget reset crash');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make('Door fixture forget reset crash', 'no-limits', 'memcoreseen');
  const dir = fixture.info.dataDir, mdb = join(dir, 'messages.db');
  const coreFile = () => ['memcore.db', join('memcore', 'index.sqlite')].map(name => join(dir, name)).find(file => existsSync(file));
  const read = <T>(file: string, query: (db: DatabaseSync) => T) => { const db = new DatabaseSync(file, { readOnly: true }); try { return query(db); } finally { db.close(); } };
  const calls = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const phrases = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, 'forgotten_phrases')} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const live = (words: string) => coreFile() ? read(coreFile()!, db => Number((db.prepare("SELECT count(*) AS n FROM notes WHERE instr(text,?)>0 AND archived=0 AND bot=?").get(words, bot.id) as { n: number }).n)) : -1;
  const exported = () => { const file = join(dir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md'); return existsSync(file) ? readFileSync(file, 'utf8') : ''; };
  const stepBack = () => installationRecoveryCommand(['memory-downgrade', '--data-dir', dir, '--to', '14']).then(done => (done as { operation?: string }).operation, (error: Error) => `refused: ${(error as Error & { code?: string }).code ?? error.message}`);
  const stop = async () => { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; };
  const seen = (text: string) => ({ forgotten: text.includes('in the loft'), kept: text.includes('in the attic'), other: text.includes('sepia gaskets') });
  try {
    const [saved, other] = await run(bot, [save('The fixture keeps umber gaskets in the loft.', `${Date.now()}-door-reset-a`), save('The fixture keeps sepia gaskets in the cellar.', `${Date.now()}-door-reset-b`)]);
    const before = results().length;
    writeFileSync(join(dir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['umber gaskets'] } }]));
    const sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    let started = false, answered = false;
    for (const until = Date.now() + 60000; !(started && answered) && Date.now() < until;) { started = phrases() > 0; answered = results().length > before; if (!(started && answered)) await new Promise(resolve => setTimeout(resolve, 50)); }
    // the forget is over once a second owner turn of the bot answers (forget-one.ts forgetGateWait); then the owner keeps the words again
    const [probe] = await run(bot, [find('sepia gaskets')]);
    const [again] = await run(bot, [save('Again: the fixture keeps umber gaskets in the attic.', `${Date.now()}-door-reset-c`)]);
    await stop();
    // every write to forgotten_phrases fails for the whole first step back; then that fault is gone
    const plant = (sql: string) => { const db = new DatabaseSync(mdb); try { db.exec('PRAGMA busy_timeout=20000'); db.exec(sql); } finally { db.close(); } };
    let first = '';
    // a write to a phrase already listed: the view's UPDATE is a DELETE and an INSERT OR REPLACE of its row, its upsert an UPDATE
    plant(`CREATE TRIGGER fixture_phrases_write_fails BEFORE UPDATE ON transcript_index_state WHEN ${isPhrase('OLD')} BEGIN SELECT RAISE(ABORT, 'fixture: this write fails'); END;
      CREATE TRIGGER fixture_phrases_delete_fails BEFORE DELETE ON transcript_index_state WHEN ${isPhrase('OLD')} BEGIN SELECT RAISE(ABORT, 'fixture: this write fails'); END`);
    try { first = String(await stepBack()); } finally { plant('DROP TRIGGER IF EXISTS fixture_phrases_write_fails; DROP TRIGGER IF EXISTS fixture_phrases_delete_fails'); }
    const gone = coreFile() === undefined, one = seen(exported());
    console.log('W-STEPBACK-RESET-CRASH first step back', first, 'core removed', gone);
    // setup: the finished forget, the kept note, and a first step back that removed the core file and wrote the kept note to the notebook
    expect({ saved: saved?.status, other: other?.status, sent, started, answered, probe: probe?.status, again: again?.status, calls: calls(), gone, one }, `W-STEPBACK-RESET-CRASH setup (first: ${first})`)
      .toEqual({ saved: 200, other: 200, sent: 202, started: true, answered: true, probe: 200, again: 200, calls: 0, gone: true, one: { forgotten: false, kept: true, other: true } });
    const retry = await stepBack();
    await startWithSwitch(true);
    const back = live('in the attic');
    await stop();
    const second = await stepBack(), two = seen(exported());
    expect({ retry, back, second, two }, 'W-STEPBACK-RESET-CRASH re-run, re-upgrade, step back')
      .toEqual({ retry: 'memory-step-back', back: 1, second: 'memory-step-back', two: { forgotten: false, kept: true, other: true } });
  } finally {
    if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await startWithSwitch(true);
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

// q1026-memint r46 class sweep (SITES.md: every way a core file numbers its notes from 1 while the words-forget cuts stay): a damaged core file
// whose 1.0.24 purge is owed is rebuilt with its purge and bring-over state rows (memcore/index.ts), so the bring-over, which resets the cuts,
// does not run again, and the rebuilt file numbered its notes from 1. A note the owner keeps after a finished forget then had a seq under the
// old cut and memory-downgrade --to 14 held it back and removed the only copy. Fixed: the rebuild carries the notes' last seq too. Entry: the
// tool routes of a started server (saves, a words forget), SIGKILL, the held table's root page broken on disk (the fixture's start plants a note in notes), a real start (the rebuild),
// a save through the tool route, SIGKILL, the recovery command. Base 0b13542669: the export lacks the kept note.
it('W-REBUILD-CUT a damaged core file rebuilt after a words forget: the note kept after it is exported by memory-downgrade --to 14', async () => {
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && entry.name !== 'Door fixture forget rebuild cut');
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const priorCopies = damagedCores();
  const bot = await make('Door fixture forget rebuild cut', 'no-limits', 'memcoreseen');
  const dir = fixture.info.dataDir, mdb = join(dir, 'messages.db');
  const read = <T>(file: string, query: (db: DatabaseSync) => T) => { const db = new DatabaseSync(file, { readOnly: true }); try { return query(db); } finally { db.close(); } };
  const calls = () => read(mdb, db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)} WHERE bot_id=?`).get(bot.id) as { n: number }).n));
  const cut = () => read(mdb, db => Number((db.prepare(`SELECT max(created_at) AS cut FROM ${forgetRows(db, 'forgotten_phrases')} WHERE bot_id=?`).get(bot.id) as { cut: number | null }).cut ?? 0));
  const live = (words: string) => existsSync(corePath()) ? read(corePath(), db => Number((db.prepare("SELECT count(*) AS n FROM notes WHERE instr(text,?)>0 AND archived=0 AND bot=?").get(words, bot.id) as { n: number }).n)) : -1;
  const exported = () => { const file = join(dir, 'workspaces', bot.id, 'memory', 'from-1.0.25.md'); return existsSync(file) ? readFileSync(file, 'utf8') : ''; };
  const stepBack = () => installationRecoveryCommand(['memory-downgrade', '--data-dir', dir, '--to', '14']).then(done => (done as { operation?: string }).operation, (error: Error) => `refused: ${(error as Error & { code?: string }).code ?? error.message}`);
  const stop = async () => { const child = fixture.child, gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; };
  try {
    const [saved, other] = await run(bot, [save('The fixture keeps ochre gaskets in the loft.', `${Date.now()}-door-rebuild-a`), save('The fixture keeps sepia gaskets in the cellar.', `${Date.now()}-door-rebuild-b`)]);
    const before = results().length;
    writeFileSync(join(dir, 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['ochre gaskets'] } }]));
    const sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    let started = false, answered = false;
    for (const until = Date.now() + 60000; !(started && answered) && Date.now() < until;) { started = cut() > 0; answered = results().length > before; if (!(started && answered)) await new Promise(resolve => setTimeout(resolve, 50)); }
    const [probe] = await run(bot, [find('sepia gaskets')]);
    await stop();
    // the purge of the 1.0.24 copy this forget made owed is still owed (the next start runs it); the held table's root page is broken on disk
    let owed = false, page = 0, size = 0;
    { const db = new DatabaseSync(corePath());
      try { db.exec('PRAGMA busy_timeout=20000'); db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        owed = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='legacy_purge_owed'").get() && db.prepare('SELECT 1 FROM legacy_purge_owed').get());
        size = Number((db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size);
        page = Number((db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='held'").get() as { rootpage: number }).rootpage); } finally { db.close(); } }
    const fd = openSync(corePath(), 'r+'); try { writeSync(fd, Buffer.from([0]), 0, 1, (page - 1) * size); } finally { closeSync(fd); }
    const asideBefore = setAside();
    const start = await startWithSwitch(true).then(() => 'started', (error: unknown) => {
      const log = restartLog(error);
      const at = log.indexOf('malformed'); return `failed: ${(at >= 0 ? log.slice(Math.max(0, at - 300), at + 1500) : log.slice(-1500)).replace(/\s+/g, ' ')}`;
    });
    const aside = setAside() - asideBefore;
    console.log('W-REBUILD-CUT start after the damage', start, 'set aside', aside);
    const [again] = start === 'started' ? await run(bot, [save('Again: the fixture keeps ochre gaskets in the attic.', `${Date.now()}-door-rebuild-c`)]) : [undefined];
    // setup: a finished forget with its cut, the owed purge, a rebuild at the start, and the note the owner kept after it
    expect({ saved: saved?.status, other: other?.status, sent, started, answered, probe: probe?.status, calls: calls(), owed, broken: page > 1, start, aside, again: again?.status, kept: live('in the attic') }, 'W-REBUILD-CUT setup')
      .toEqual({ saved: 200, other: 200, sent: 202, started: true, answered: true, probe: 200, calls: 0, owed: true, broken: true, start: 'started', aside: 1, again: 200, kept: 1 });
    await stop();
    const done = await stepBack(), text = exported();
    expect({ done, kept: text.includes('in the attic'), forgotten: text.includes('in the loft') }, 'W-REBUILD-CUT step back after the rebuild')
      .toEqual({ done: 'memory-step-back', kept: true, forgotten: false });
  } finally {
    // This test leaves a real safety copy that would keep the next test's unrelated Forget pending.
    for (const name of damagedCores()) if (!priorCopies.includes(name)) rmSync(join(dir, name));
    // a start the damaged file stopped: the damaged file (a fixture) goes, so the shared server ends running
    if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await startWithSwitch(true).catch(async () => { for (const name of ['', '-wal', '-shm']) rmSync(corePath() + name, { force: true }); await startWithSwitch(true); });
    await api('DELETE', `/api/bots/${bot.id}`);
  }
}, 300000);

}

if (group === 'Switch' || switchRecovery) {
// DESIGN-MEMINT-SWITCHOFF-1026 rev 2a R1 (MAIN-RULING :15218 on ASTRA :15225 forget-one.ts:231, built per MAIN-RULING :15242; replaces
// W-SWITCHOFF-FINISH): a start with the switch off beside a core file let the old layer save into the 1.0.24 copy, whose bring-over was done,
// and the next owed purge destroyed those saves (and the copy still served the forgotten words while off). R1: that start is refused with
// MEMORY_CORE_NEEDS_SWITCH before any turn (memory/routes.ts memcoreOpenAtStart, index.ts) and changes nothing in memory: the core file's
// bytes, the 1.0.24 copy's rows, the forget's call rows and the bot's notebooks. The legal way off is the step back, then the switch-off start
// (no core file: admitted, G1), whose saves the next switch-on start brings over into a NEW core. Fixture: a step back (no core file), the
// 1.0.24 copy holding N=10 records of the bot and one with the words, a switch-on start that brings them over (asserted as setup).
// Entry: real starts of the built server (fixture.restart), the shipped memory tools of an owner turn, the recovery command.
const offRead = <T>(file: string, query: (db: DatabaseSync) => T) => { const db = new DatabaseSync(file, { readOnly: true }); try { return query(db); } finally { db.close(); } };
const offDir = () => fixture.info.dataDir, offMdb = () => join(offDir(), 'messages.db');
const offOwed = () => offRead(offMdb(), db => Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, FORGET_OWED)}`).get() as { n: number }).n));
const offLive = (words: string) => existsSync(corePath()) ? offRead(corePath(), db => Number((db.prepare('SELECT count(*) AS n FROM notes WHERE instr(text,?)>0 AND archived=0').get(words) as { n: number }).n)) : -1;
const offStepBack = () => installationRecoveryCommand(['memory-downgrade', '--data-dir', offDir(), '--to', '14']).then(done => (done as { operation?: string }).operation, (error: Error) => `refused: ${(error as Error & { code?: string }).code ?? error.message}`);
const offStop = async () => { const child = fixture.child; if (child.exitCode !== null || child.signalCode !== null) return; const gone = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await gone; };
const offExported = (botId: string) => { const file = join(offDir(), 'workspaces', botId, 'memory', 'from-1.0.25.md'); return existsSync(file) ? readFileSync(file, 'utf8') : ''; };
/** What R1 promises a refused start leaves alone, read with the server stopped. */
const offState = (botId: string) => {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16), nb = join(offDir(), 'workspaces', botId, 'memory');
  const core = ['memcore.db', 'memcore.db-wal'].map(name => join(offDir(), name)).filter(file => existsSync(file)).map(file => readFileSync(file).toString('latin1')).join('|');
  const notebooks = existsSync(nb) ? readdirSync(nb, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort().map(name => `${name}:${readFileSync(join(nb, name), 'latin1')}`).join('|') : '';
  return { core: hash(core), copy: hash(JSON.stringify(offRead(offMdb(), db => db.prepare('SELECT id,version,state,text FROM memory_records ORDER BY id,version').all()))),
    owed: JSON.stringify(offRead(offMdb(), db => db.prepare(`SELECT * FROM ${forgetRows(db, FORGET_OWED)} ORDER BY 1,2`).all())), notebooks: hash(notebooks) };
};
/** A start with the switch off: 'admitted' (serving) or the code it stopped with (its own log). */
const offStart = async (): Promise<string> => {
  writeFileSync(join(offDir(), 'memcore-switch-off'), '1');
  try { await restartFixture(); } catch (error) { return /MEMORY_CORE_NEEDS_SWITCH/.test(restartLog(error)) ? 'MEMORY_CORE_NEEDS_SWITCH' : 'stopped other'; }
  headers = { 'x-murage-surface': 'desktop', 'x-murage-surface-secret': (await api('GET', '/api/desktop-secret')).body.secret };
  return 'admitted';
};
/** The bot, a step back (no core file), the copy with N records (10, or 1000 for the W-OFF1 N=1000 row) and one holding the words, a switch-on start bringing them over. */
async function offFixture(word: string, words: string, n = 10): Promise<{ bot: Bot; setup: unknown }> {
  const spare = ((await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>).find(entry => entry.name.startsWith('Door fixture ') && !entry.name.startsWith('Door fixture off'));
  if (spare) expect((await api('DELETE', `/api/bots/${spare.id}`)).status).toBeLessThan(300);
  const bot = await make(`Door fixture off ${word}`, 'no-limits', 'memcoreseen');
  await offStop();
  const back = await offStepBack();
  const db = new DatabaseSync(offMdb());
  try { const now = Date.now(), scope = `door-off-${word}`;
    db.prepare("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES(?,'bot',?,'[]',0)").run(scope, bot.id);
    const add = db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,valid_to,supersedes_id,created_at) VALUES(?,1,?,'fact',?,'owner-statement','active',0,?,NULL,NULL,?)");
    db.exec('BEGIN'); for (let i = 0; i < n; i++) add.run(`${scope}-${i}`, scope, `The fixture keeps ${word} item ${i} in the shed.`, now, now);
    add.run(`${scope}-w`, scope, `The fixture keeps ${words} in the loft.`, now, now); db.exec('COMMIT'); } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  await startWithSwitch(true);
  return { bot, setup: { back, items: offLive(`${word} item`), words: offLive(words) } };
}
const OFF_SETUP = { back: 'memory-step-back', items: 10, words: 1 };
/** The words forget of an owner turn (memory_forget {words}) killed after its call row, before its core delete (a second connection holds
 *  the core file's write lock, as W-STEPBACK-OWED), the server stopped with the row kept. */
async function offKilledForget(bot: Bot, words: string) {
  const core = new DatabaseSync(corePath()), reader = new DatabaseSync(offMdb());
  let sent = 0, milestone = false;
  try {
    core.exec('BEGIN IMMEDIATE');
    reader.exec('BEGIN'); reader.prepare('SELECT count(*) AS n FROM sqlite_schema').get();
    writeFileSync(join(offDir(), 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: [words] } }]));
    sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    for (const until = Date.now() + 15000; !milestone && Date.now() < until;) { milestone = offOwed() > 0; if (!milestone) await new Promise(resolve => setTimeout(resolve, 10)); }
    await offStop();
  } finally { if (core.isTransaction) core.exec('ROLLBACK'); core.close(); if (reader.isTransaction) reader.exec('ROLLBACK'); reader.close(); }
  return { sent, milestone, owed: offOwed() > 0, live: offLive(words) };
}
/** The legal way off and back on: the step back (its export keeps the items, not the words), a switch-off start with no core file (G1: it
 *  serves, and the owner's memory_save there is an active record of the old layer), then a switch-on start: that save is a live note of the new core. */
async function offLegalPath(bot: Bot, word: string, words: string) {
  const back = await offStepBack(), text = offExported(bot.id);
  const start = await offStart();
  // the old layer's memory_save (switch off: no call time; its evidence quotes the owner's own line of this turn)
  const line = `The ${word} lanterns are on the porch.`;
  const saved = start === 'admitted' ? (await run(bot, [{ route: SAVE, body: { text: `The fixture keeps ${word} lanterns on the porch.`, evidence: [{ quote: line }], idempotencyKey: `off-${word}-r` } }], undefined, line))[0]?.status : 0;
  const state = offRead(offMdb(), db => (db.prepare('SELECT state FROM memory_records WHERE instr(text,?)>0 ORDER BY created_at DESC').get(`${word} lanterns`) as { state?: string } | undefined)?.state ?? null);
  await startWithSwitch(true);
  const next = await turnOf(bot, [find(`${word} lanterns`)]); // the owner's next turn on the new core: its memory_search answers
  // (no search hit or prompt line is asserted: the bring-over writes no lexical row, memcore/legacy-v14.ts:74-82, and an unpinned note is not rendered)
  const found = { search: next.calls[0]?.status, core: offLive(`The fixture keeps ${word} lanterns on the porch.`) };
  return { exit: { back, items: text.includes(`${word} item 9`), forgotten: text.includes(words) }, g1: { start, saved, state }, on: { found, live: offLive(words), copy: oldRows(words) } };
}
const OFF_EXIT = { back: 'memory-step-back', items: true, forgotten: false }, OFF_G1 = { start: 'admitted', saved: 200, state: 'active' }, OFF_ON = { found: { search: 200, core: 1 }, live: 0, copy: 0 };
const offRestore = async (bot: Bot | undefined) => {
  const running = fixture.child.exitCode === null && fixture.child.signalCode === null;
  const settled = running && !existsSync(join(offDir(), 'memcore-switch-off')) && offOwed() === 0
    && await api('GET', '/api/bots?messages=0').then(({ body }) => body.bots?.every((entry: { busy?: boolean }) => !entry.busy) === true, () => false);
  if (!settled) await startWithSwitch(true).catch(async () => { for (const name of ['', '-wal', '-shm']) rmSync(corePath() + name, { force: true }); await startWithSwitch(true); });
  if (bot) await api('DELETE', `/api/bots/${bot.id}`);
  // The next row starts with a core file of its own. A chat memory saved with the switch off comes over as a note of no bot
  // (memcore/legacy-v14.ts scopeBots), it outlives the bot, and the next row's step back refuses while it is there.
  await offStop();
  for (const name of ['', '-wal', '-shm']) rmSync(corePath() + name, { force: true });
  await startWithSwitch(true);
};

if (!switchRecovery) {
for (const n of [10, 1000]) it(`W-OFF1 (N=${n}) a plain switch-off start beside an intact core file is refused (MEMORY_CORE_NEEDS_SWITCH) and changes nothing in memory; G2 the switch-on start serves`, async () => {
  let bot: Bot | undefined;
  try {
    const word = n === 10 ? 'cobalt' : 'cerulean', made = await offFixture(word, `${word} spindles`, n); bot = made.bot;
    expect(made.setup, `W-OFF1 setup N=${n}`).toEqual({ ...OFF_SETUP, items: n });
    // W-OFF1: a plain restart with the switch off, intact core
    await offStop();
    const before1 = offState(bot.id), start1 = await offStart(), after1 = offState(bot.id);
    expect({ start: start1, same: after1 }, `W-OFF1 switch-off start, intact core, N=${n}`).toEqual({ start: 'MEMORY_CORE_NEEDS_SWITCH', same: before1 });
    // G2: switch on, core present: starts and serves
    await startWithSwitch(true);
    const g2 = (await run(bot, [find(`${word} spindles`)]))[0];
    // a guard: it starts and its memory_search answers; the brought-over note is live in the core (no search hit: see offLegalPath)
    expect({ search: g2?.status, live: offLive(`${word} spindles`) }, 'G2 switch-on start with the core').toEqual({ search: 200, live: 1 });
  } finally { await offRestore(bot); }
}, 600000);

it('W-OFF2 a switch-off start after a door forget is refused (MEMORY_CORE_NEEDS_SWITCH) and changes nothing in memory; the step back then a switch-off start keeps the owner\'s save, which is still there as a note after the next switch-on start, and the words are in no store', async () => {
  let bot: Bot | undefined;
  try {
    const made = await offFixture('indigo', 'indigo spindles'); bot = made.bot;
    expect(made.setup, 'W-OFF2 fixture').toEqual(OFF_SETUP);
    // a door forget with the switch on (marks the copy's purge owed), then a switch-off start
    writeFileSync(join(offDir(), 'memcore-door-plan.json'), JSON.stringify([{ route: FORGET, body: { words: ['indigo spindles'] } }]));
    const sent = (await api('POST', `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Door turn ${++turn}.` })).status;
    // The core delete precedes the final debt removal. This row kills only after both have committed.
    for (const until = Date.now() + 30000; (offLive('indigo spindles') !== 0 || offOwed() !== 0) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
    await offStop();
    expect({ sent, live: offLive('indigo spindles'), owed: offOwed() }, 'W-OFF2 setup: the door forget finished').toEqual({ sent: 202, live: 0, owed: 0 });
    const before2 = offState(bot.id), start2 = await offStart(), after2 = offState(bot.id);
    expect({ start: start2, same: after2 }, 'W-OFF2 switch-off start after a door forget').toEqual({ start: 'MEMORY_CORE_NEEDS_SWITCH', same: before2 });
    const legal = await offLegalPath(bot, 'indigo', 'indigo spindles');
    expect(legal.g1, 'G1 switch-off start with no core file serves and keeps the save').toEqual(OFF_G1);
    expect({ exit: legal.exit, on: legal.on }, 'W-OFF2 legal path: step back, switch-off save, switch-on start').toEqual({ exit: OFF_EXIT, on: OFF_ON });
  } finally { await offRestore(bot); }
}, 600000);

it('W-OFF3 a switch-off start after a words forget killed before its core delete is refused and changes nothing (call row kept, no purge mark, notebook untouched); the switch-on start finishes it and the save is still there as a note after the legal path', async () => {
  let bot: Bot | undefined;
  try {
    const made = await offFixture('sienna', 'sienna rivets'); bot = made.bot;
    expect(made.setup, 'W-OFF3 fixture').toEqual(OFF_SETUP);
    const crashed = await offKilledForget(bot, 'sienna rivets');
    // the bot's notebook holds the words too (a line the owner kept there): a finish that ran with the switch off would rewrite it
    const nb = join(offDir(), 'workspaces', bot.id, 'memory'); mkdirSync(nb, { recursive: true }); writeFileSync(join(nb, 'owner-lines.md'), '- The sienna rivets stay in the van.\n');
    expect(crashed, 'W-OFF3 setup: forget killed with its call row').toEqual({ sent: 202, milestone: true, owed: true, live: 1 });
    const before = offState(bot.id), start = await offStart(), after = offState(bot.id);
    expect({ start, same: after }, 'W-OFF3 switch-off start: debt kept, no mark').toEqual({ start: 'MEMORY_CORE_NEEDS_SWITCH', same: before });
    await startWithSwitch(true);
    const finished = { owed: offOwed(), live: offLive('sienna rivets') };
    await offStop();
    const legal = await offLegalPath(bot, 'sienna', 'sienna rivets');
    expect({ finished, g1: legal.g1, exit: legal.exit, on: legal.on }, 'W-OFF3 switch-on finish, then the legal path').toEqual({ finished: { owed: 0, live: 0 }, g1: OFF_G1, exit: OFF_EXIT, on: OFF_ON });
  } finally { await offRestore(bot); }
}, 600000);

} else {
for (const shape of ['no-bring-over', 'damaged'] as const) it(`W-OFF4 (${shape}) a switch-off start beside a core with no bring-over row, or beside a recoverably damaged core, with a forget owed, is refused, sets nothing aside and keeps the debt; the switch-on start then finishes and the words are in no store or export`, async () => {
  const word = shape === 'damaged' ? 'viridian' : 'carmine', words = `${word} gaskets`;
  let bot: Bot | undefined;
  try {
    const made = await offFixture(word, words); bot = made.bot;
    const crashed = await offKilledForget(bot, words);
    if (shape === 'no-bring-over') { const db = new DatabaseSync(corePath()); try { db.exec('PRAGMA busy_timeout=20000'); db.exec('DELETE FROM legacy_bring_over'); } finally { db.close(); } }
    else {
      let page = 0, size = 0;
      { const db = new DatabaseSync(corePath());
        try { db.exec('PRAGMA busy_timeout=20000'); db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
          size = Number((db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size);
          page = Number((db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='held'").get() as { rootpage: number }).rootpage); } finally { db.close(); } }
      const fd = openSync(corePath(), 'r+'); try { writeSync(fd, Buffer.from([0]), 0, 1, (page - 1) * size); } finally { closeSync(fd); }
    }
    expect({ setup: made.setup, crashed }, `W-OFF4 setup ${shape}`).toEqual({ setup: OFF_SETUP, crashed: { sent: 202, milestone: true, owed: true, live: 1 } });
    const priorCopies = damagedCores(), aside = priorCopies.length, before = offState(bot.id), start = await offStart(), after = offState(bot.id);
    expect({ start, aside: setAside() - aside, same: after }, `W-OFF4 switch-off start ${shape}`).toEqual({ start: 'MEMORY_CORE_NEEDS_SWITCH', aside: 0, same: before });
    await startWithSwitch(true);
    const status = (await api('GET', '/api/memory/status')).body.forget;
    await offStop();
    // the words gone after the switch-on start: in the core, and in the step back's export (the first finish can leave the copy's purge owed: 2a)
    const live = offLive(words), first = await offStepBack();
    if (shape === 'damaged') {
      const copies = damagedCores().filter(name => !priorCopies.includes(name)).map(name => join(offDir(), name));
      expect({ first, owed: rescueOwed(), count: copies.length, named: (status.rescueCopies ?? []).map((copy: { place: string }) => ({ ...copy, place: placeOf(copy.place) })) }, 'H130 rebuilt core after a killed Forget')
        .toEqual({ first: 'refused: MEMORY_FORGET_UNFINISHED', owed: true, count: 1, named: copies.map(place => ({ place: placeOf(place) })) });
      for (const file of copies) rmSync(file); // the owner removes the safety copy before trying again
    }
    let second: string | null = null;
    if (first !== 'memory-step-back') { await startWithSwitch(true); await offStop(); second = (await offStepBack()) ?? null; }
    const text = offExported(bot.id);
    const row = { live, done: [first, second].includes('memory-step-back'), items: text.includes(`${word} item 9`), forgotten: text.includes(words), copy: oldRows(words) };
    await startWithSwitch(true);
    expect(row, `W-OFF4 words gone after the switch-on start ${shape}`).toEqual({ live: 0, done: true, items: true, forgotten: false, copy: 0 });
  } finally { await offRestore(bot); }
}, 900000);

// W-OFF5 (design rev 2a): a step back that died before it removed the core file leaves its step_back_begun mark (memcore/step-back.ts) and a
// half-written hand-over. Here it fails for real in the recovery command: a folder (holding a file) sits where the bot's export file goes, so
// the export's rename throws after the mark and the recorded lines, with the core file kept (setup asserted). A switch-off start beside it is
// refused and leaves the notebooks as they are; with that folder gone, the step back run again succeeds.
it('W-OFF5 a switch-off start after a step back that died before removing the core file (step_back_begun) is refused and leaves the notebooks untouched; the step back run again succeeds', async () => {
  let bot: Bot | undefined;
  const nb = () => join(offDir(), 'workspaces', bot!.id, 'memory');
  try {
    const made = await offFixture('saffron', 'saffron hinges'); bot = made.bot;
    // a note the owner saved on the core (the brought-over ones stay in the unpurged 1.0.24 copy, so the step back exports only this one)
    const [kept] = await run(bot, [save('The fixture keeps saffron pulleys on the hook.', `${Date.now()}-door-off5`)]);
    await offStop();
    const blocker = join(nb(), 'from-1.0.25.md');
    mkdirSync(blocker, { recursive: true }); writeFileSync(join(blocker, 'keep'), '1'); writeFileSync(join(nb(), 'owner-lines.md'), '- The saffron hinges stay in the van.\n');
    const died = await offStepBack();
    rmSync(blocker, { recursive: true, force: true });
    const begun = existsSync(corePath()) ? offRead(corePath(), db => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='step_back_begun'").get())) : false;
    expect({ setup: made.setup, kept: kept?.status, died: /^refused: /.test(died ?? ''), core: existsSync(corePath()), begun }, 'W-OFF5 setup: the step back died with the core file kept')
      .toEqual({ setup: OFF_SETUP, kept: 200, died: true, core: true, begun: true });
    const before = offState(bot.id), start = await offStart(), after = offState(bot.id);
    expect({ start, same: after }, 'W-OFF5 switch-off start after a died step back').toEqual({ start: 'MEMORY_CORE_NEEDS_SWITCH', same: before });
    const again = await offStepBack(), text = offExported(bot.id);
    expect({ again, core: existsSync(corePath()), kept: text.includes('saffron pulleys on the hook') }, 'W-OFF5 the step back run again').toEqual({ again: 'memory-step-back', core: false, kept: true });
  } finally { await offRestore(bot); }
}, 600000);

// W-OFF6 (design rev 2a): a backup holding the core file, restored over the folder, reviewed and activated by the recovery command (the order of
// memcore-backup-restore-1026-api.test.ts W14), then a start with the switch off: refused like any other folder holding the core file.
it('W-OFF6 a switch-off start of a restored, reviewed and activated backup that holds the core file is refused (MEMORY_CORE_NEEDS_SWITCH) and changes nothing in memory', async () => {
  let bot: Bot | undefined;
  const archive = join(offDir(), '..', `door-off6-${process.pid}.zip`);
  try {
    const made = await offFixture('umber', 'umber hinges'); bot = made.bot;
    await offStop();
    // the test launcher's own start files sit in the data folder; a backup leaves out a name Murage does not know, so they are put back
    const launcher = readdirSync(offDir()).filter(name => name.startsWith('.verification-instrumentation')).map(name => [name, readFileSync(join(offDir(), name))] as const);
    const { sha256 } = await installationRecoveryCommand(['backup', '--data-dir', offDir(), '--output', archive]) as { sha256: string };
    for (const name of ['', '-wal', '-shm']) rmSync(corePath() + name, { force: true }); // gone from the folder: only the restore brings it back
    await installationRecoveryCommand(['restore', '--data-dir', offDir(), '--archive', archive, '--sha256', sha256]);
    const review = await installationRecoveryCommand(['review', '--data-dir', offDir()]) as { reviewHash: string };
    const activated = await installationRecoveryCommand(['activate', '--data-dir', offDir(), '--review-hash', review.reviewHash, '--acknowledge-notice', 'yes']).then(() => true);
    for (const [name, bytes] of launcher) writeFileSync(join(offDir(), name), bytes);
    expect({ setup: made.setup, activated, items: offLive('umber item'), words: offLive('umber hinges') }, 'W-OFF6 setup: the restored backup holds the core file')
      .toEqual({ setup: OFF_SETUP, activated: true, items: 10, words: 1 });
    const before = offState(bot.id), start = await offStart(), after = offState(bot.id);
    expect({ start, same: after }, 'W-OFF6 switch-off start of the restored backup').toEqual({ start: 'MEMORY_CORE_NEEDS_SWITCH', same: before });
  } finally { rmSync(archive, { force: true }); await offRestore(bot); }
}, 600000);
}
if (!switchRecovery) {
// q1026-h76off (MEASURE ONLY, no product change): with the core OFF (the shipped default: a switch-off start with no core file, legal G1)
// can the words of a 1.0.24 memory X reach an HTTP chat engine's NEXT request of the turn after the owner forgot X mid-turn? The three
// drivers that send the whole history again at every tool round (openai-compat, grok, minimax: drivers/openai-chat.ts) record their
// request bodies at the fake Flux address. X is saved by the bot's own memory_save in a second chat of the bot (the owner's words), and comes
// into the turn by recall at its start (recall), a pin (pin), a memory_search result (search) or a memory_get of its handle (get); it is
// forgotten after the turn's first answer by the Memory screen (forget record), the Settings words Forget (notes-forget phrase), or the bot's
// memory_forget in the owner's own turn, by id (bot) or by words (botwords). The row prints its table (H76OFF-ROW) and asserts the
// recorder sees X in each vector's control, and that after a Forget on the screen no next message and no restart carries X.
const matrixEngines = [['openai-compat', 'memcoreflux'], ['grok', 'memcoregrok'], ['minimax', 'memcoreminimax']] as const;
it.each(matrixEngines.map(([engine, instanceId], index) => ({ engine, instanceId, index })))('H76OFF-MATRIX core off ($engine): does the next HTTP round after a mid-turn forget carry the forgotten words', async ({ engine, instanceId, index }) => {
  const vectors = ['recall', 'pin', 'search', 'get'] as const, kinds = ['control', 'screen', 'words', 'bot', 'botwords'] as const;
  // Each engine steps back from its own core. Legacy saves from one engine must not affect the next step back.
  await upgradeFolder();
  await offStop();
  const back = await offStepBack(), start = await offStart();
  expect({ back, start }).toEqual({ back: 'memory-step-back', start: 'admitted' });
  // the switch is shown off: a start with the switch-off file, no core file, and the core's owner list is not an action (memory-notes.ts coreSwitchedOff)
  const listed = await api('POST', '/api/memory/action', { action: 'notes-list' });
  console.log(`H76OFF-SETUP ${JSON.stringify({ back, start, coreFile: existsSync(corePath()), notesList: `${listed.status}:${listed.body?.error}` })}`);
  const file = (name: string) => join(offDir(), name);
  // a later line's cell: whether X reached the provider, or why no request was seen (a refused POST and a silent turn are told apart)
  const laterCell = (bot: Bot, words: string) => fluxTurn(bot, bot.threadId, `Door turn ${++turn}: what does the fixture keep in the loft?`)
    .then(next => next.length ? next.some(request => request.sent.includes(words)) : 'no-request', (error: unknown) => `no-request(${String((error as Error)?.message ?? error).split('\n')[0].slice(0, 80)})`);
  const busyOf = async (bot: Bot) => (await api('GET', '/api/bots?messages=0')).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
  const cells: Array<{ engine: string; vector: string; kind: string; bot: Bot; words: string; record: { id: string; version: number } | null; saved: string }> = [];
  let i = index * vectors.length * kinds.length;
  for (const vector of vectors) for (const kind of kinds) {
    const tag = String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26)); i++;
    const bot = await make(`Door fixture h76off ${tag}`, 'no-limits', instanceId), words = `saffron ledger ${tag}${tag}`, fact = `The fixture keeps ${words} in the loft.`;
    const second = (await api('POST', `/api/bots/${bot.id}/tasks`, { title: `Door fixture h76off ${tag} save chat` })).body.task?.threadId as string;
    const saving = await fluxTurn(bot, second, `Please remember: ${fact}`, [{ route: SAVE, body: { text: fact, evidence: [{ quote: fact }], claimType: 'owner-statement', idempotencyKey: `h76off-${tag}` } }]);
    const answer = saving[0]?.calls[0], record = typeof answer?.result?.candidateId === 'string' ? { id: answer.result.candidateId as string, version: 1 } : null;
    let saved = `${answer?.status}:${answer?.result?.state ?? answer?.result?.error ?? 'none'}`;
    if (vector === 'pin' && record) { const pinned = await api('POST', '/api/memory/action', { action: 'pin', id: record.id, version: record.version, pinned: true }); saved += ` pin:${pinned.status}`; }
    cells.push({ engine, vector, kind, bot, words, record, saved });
  }
  const rows: any[] = [];
  for (const cell of cells) {
    for (const name of ['memcoreflux-open', 'memcoreflux-hold', 'memcoreflux-hold.waiting']) rmSync(file(name), { force: true });
    const steps = cell.vector === 'search' ? [{ tool: 'memory_search', arguments: { query: 'what the fixture keeps in the loft' } }]
      : cell.vector === 'get' ? [{ tool: 'memory_get', arguments: { handles: [{ handle: 'm1' }] } }] : [];
    const last = cell.kind === 'bot' ? { tool: 'memory_forget', arguments: cell.record ?? { id: 'none', version: 1 } }
      : cell.kind === 'botwords' ? { tool: 'memory_forget', arguments: { words: [cell.words] } } : { tool: 'memory_search', arguments: { query: 'zz-none' }, arm: true };
    writeFileSync(file('memcore-door-plan.json'), JSON.stringify([...steps, last]));
    const before = fluxSent().length;
    const sent = (await api('POST', `/api/bots/${cell.bot.id}/messages`, { threadId: cell.bot.threadId, text: `Door turn ${++turn}: what does the fixture keep in the loft?` })).status;
    let forgot = 'n/a', held = false, answeredBeforeOpen: boolean | 'n/a' = 'n/a';
    if (cell.kind === 'control' || cell.kind === 'screen' || cell.kind === 'words') {
      held = await expect.poll(() => existsSync(file('memcoreflux-hold.waiting')), { timeout: 60000 }).toBe(true).then(() => true, () => false);
      if (cell.kind !== 'control') {
        const forgetting = api('POST', '/api/memory/action', cell.kind === 'screen' ? { action: 'forget', kind: 'record', id: cell.record?.id ?? 'none' } : { action: 'notes-forget', phrase: cell.words, idempotencyKey: `${Date.now()}-h76off` });
        // recorded: did the forget answer before the held request was let go (false = released after 10 s with the forget still open)
        answeredBeforeOpen = await Promise.race([forgetting.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 10000))]);
        writeFileSync(file('memcoreflux-open'), '1');
        const answer = await forgetting; forgot = `${answer.status}${answer.body?.code ? ':' + answer.body.code : answer.body?.error ? ':' + String(answer.body.error).slice(0, 40) : ''}`;
      } else writeFileSync(file('memcoreflux-open'), '1');
    }
    let ended = false;
    for (const until = Date.now() + 60000; !(ended = !(await busyOf(cell.bot))) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
    rmSync(file('memcoreflux-open'), { force: true });
    await new Promise(resolve => setTimeout(resolve, 500)); // a late request of the turn lands here
    const requests = fluxSent().slice(before) as FluxRequest[], k = steps.length, probe = requests[k + 1];
    let toolAnswer: string | undefined;
    if (cell.kind.startsWith('bot') && probe) { try { toolAnswer = String((JSON.parse(probe.sent).messages ?? []).filter((message: any) => message?.role === 'tool').pop()?.content ?? '').slice(0, 200); } catch { toolAnswer = 'unparsed'; } }
    const shown = (await api('GET', `/api/threads/${cell.bot.threadId}/messages?limit=100`)).body;
    const replies = (shown.messages ?? []).filter((message: any) => message.role !== 'user').map((message: any) => String(message.text ?? '').slice(0, 80));
    rows.push({ engine: cell.engine, vector: cell.vector, kind: cell.kind, saved: cell.saved, sent, held, forgot, answeredBeforeOpen, requests: requests.length,
      inRequest: requests.map(request => request.sent.includes(cell.words)), given: requests.slice(0, k + 1).some(request => request.sent.includes(cell.words)),
      afterForget: probe ? probe.sent.includes(cell.words) : 'no-request', toolAnswer, ended, shown: replies.slice(-1)[0] ?? null, shownHasWords: JSON.stringify(shown).includes(cell.words) });
    rows[rows.length - 1].nextTurn = await laterCell(cell.bot, cell.words);
  }
  for (const name of ['memcoreflux-open', 'memcoreflux-hold', 'memcoreflux-hold.waiting']) rmSync(file(name), { force: true });
  const restarted = await offStart();
  expect(restarted).toBe('admitted');
  for (const [index, cell] of cells.entries()) {
    rows[index].afterRestart = await laterCell(cell.bot, cell.words);
  }
  for (const row of rows) console.log(`H76OFF-ROW ${JSON.stringify(row)}`);
  console.log(`H76OFF-RESTART ${restarted} coreFile=${existsSync(corePath())}`);
  expect({ coreFile: existsSync(corePath()), notesList: listed.status }).toEqual({ coreFile: false, notesList: 400 });
  // the recorder sees X: in every vector's control the next request was really held, and the words reach the provider before and after
  // the held point (a missed hold makes afterForget a request from no held point, so held is part of the guard)
  expect(rows.filter(row => row.kind === 'control').map(row => [row.engine, row.vector, row.held, row.given, row.afterForget]))
    .toEqual(vectors.map(vector => [engine, vector, true, true, true]));
  // Without a Forget the next message still carries the words, so their absence below is the Forget's work.
  expect(rows.filter(row => row.kind === 'control').map(row => [row.engine, row.vector, row.nextTurn])).toEqual(vectors.map(vector => [engine, vector, true]));
  expect(rows.some(row => row.kind === 'control' && row.afterRestart === true), `${engine}: the recorder sees the words after the restart`).toBe(true);
  // A Forget that answered 200: no later message and no restart carries the words.
  expect(rows.filter(row => row.kind === 'screen').map(row => [row.engine, row.vector, row.held, row.forgot, row.nextTurn, row.afterRestart]), 'forgotten words after a Forget on the Memory screen')
    .toEqual(vectors.map(vector => [engine, vector, true, '200', false, false]));
  // The bot has no forget tool with the core off: the call is answered as not run, so the bot is never told that the words are gone.
  expect(rows.filter(row => row.kind.startsWith('bot')).map(row => /"ok":false.*nothing ran/.test(row.toolAnswer ?? '')), 'the bot is told that nothing was forgotten').toEqual(Array(vectors.length * 2).fill(true));
  // The words Forget needs the core: refused, never answered as done.
  expect(rows.filter(row => row.kind === 'words').map(row => row.forgot), 'words Forget with the core off').toEqual(Array(vectors.length).fill('400:INVALID_MEMORY_ARGUMENTS'));
}, 1500000);
}
}

// r46, ASTRA :14059 (the cleanup at :126 had no behavioural witness): no bot an earlier row made is left in the workspace when the rows are done,
// also when a row failed before its own delete; the workspace holds 100 bots (index.ts MAX_WORKSPACE_BOTS), so a bot left behind is one a later
// row cannot make. toolsBot is the one bot a later row reuses. A row that killed the server last leaves none running: start it for the read.
async function collectRemainingBots() {
  if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await startWithSwitch(true);
  // Check this finished history before stopping its background workers.
  const bots = (await api('GET', '/api/bots?messages=0')).body.bots as Array<{ id: string; name: string }>;
  remainingBots.push(...bots.filter(entry => madeInFile.has(entry.id) && entry.id !== toolsBot?.id).map(entry => `${entry.name} ${entry.id}`));
}
afterAll(async () => {
  if (!fixture) return;
  try { await collectRemainingBots(); } finally { await fixture.close(); }
});
  });
}

test('W-CLEANUP-BOTS no bot an earlier row made is left when the rows are done, also from a row that failed before its own delete', ({ expect }) => {
  // Sean (1.0.25 revokekeep, 12-09): “a Forget never stops the owner's own direct turn; the forgotten words stay out of what is stored.”
  const left = remainingBots;
  expect(left, `left ${JSON.stringify(left)}; refused deletes ${JSON.stringify(refusedDeletes)}`).toEqual([]);
}, 120000);
