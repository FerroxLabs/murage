// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 (MAIN-RULING :15088): one finished No-limits handoff stopped the app at
// startup. issueWorkAudience writes execution_audience with an `admission`
// object; the startup authority check (validateProjectAuthority) refused it.
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR } from './config.ts';
import { removeTempDirSync, waitForExit } from './testing/cleanup.ts';
import { freePortBlock } from './testing/ports.ts';
import { fakeEngineImportArgs, powerBlockTestEnv } from './testing/power-block-test.ts';
import { Store } from './store.ts';
import { setExecutionStore, validExecutionAudience } from './execution-audience.ts';
import { bindServiceTurn } from './service-no-limits.ts';
import { closeDatabase, database } from './database.ts';
import { insertRoomRequest } from './room-requests.ts';
import { reconcileProjectRecords } from './project-migration.ts';
import { assertProjectTablesPaused, prepareProjectTablesForRestore } from './project-tables.ts';
import type { ExecutionAudience } from './work-admission.ts';

const stopTurns: Array<() => void> = [];
// each witness starts from an empty data dir: rows from one case never reach another's startup check
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(() => { for (const stop of stopTurns.splice(0)) stop(); setExecutionStore(undefined as unknown as Store); });

let seq = 0;
/** An owner No-limits handoff written by the real runtime writer (insertRoomRequest -> issueWorkAudience), then finished. */
function finishedNoLimitsHandoff() {
  const n = ++seq;
  const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
  const from = store.createBot({ name: 'Boot source ' + n, section: 'Boot A' });
  const target = store.createBot({ name: 'Boot target ' + n, section: 'Boot B' });
  store.patchBot(from.id, { autoApprove: true, fullAccess: true, noLimits: true, permissionExplicit: true });
  setExecutionStore(store);
  const room = store.createGroup('Boot room ' + n, [from.id]);
  let active = true; stopTurns.push(() => { active = false; });
  bindServiceTurn('boot-admission-' + n, room.threadId, from.id, () => active, () => ({ ownerAudience: true, origin: 'owner', noLimits: true }));
  const parent = insertRoomRequest(database(), { groupId: room.id, targetThreadId: room.threadId, toBotId: from.id, verb: 'room_turn', fromKind: 'owner', admissionKey: 'boot-parent-' + n, now: 1,
    lineage: { rootThreadId: room.threadId, origin: 'desktop', audienceFingerprint: 'owner', notOwnerAudience: false, unattended: false } }).request;
  const child = insertRoomRequest(database(), { parentId: parent.id, groupId: room.id, targetThreadId: target.threadId, fromBotId: from.id, toBotId: target.id, returnThreadId: room.threadId, verb: 'ask', fromKind: 'bot', admissionKey: 'boot-child-' + n, now: 2 }).request;
  database().prepare("UPDATE room_requests SET state='done', finished_at=3 WHERE id IN (?,?)").run(parent.id, child.id);
  const stored = JSON.parse(String(database().prepare('SELECT execution_audience FROM room_requests WHERE id=?').get(child.id)!.execution_audience)) as ExecutionAudience;
  // setup guard: the row is the runtime's admission shape, before any startup check runs
  expect(stored.admission?.kind).toBe('owner-no-limits-admitted');
  return { store, child, stored, room };
}
function thrown(run: () => unknown): unknown { try { run(); return undefined; } catch (error) { return error; } } const refusal = (run: () => unknown): string | undefined => { const error = thrown(run) as { cause?: { message?: string } } | undefined; return error === undefined ? undefined : error.cause?.message ?? String(error); };
const ctxOf = (store: Store) => ({ groups: store.groups as Array<{ id: string; channelProject?: unknown }>, botIds: new Set(store.bots.map(bot => bot.id)), now: Date.now() });

// The customer path: the app process (server/index.ts) starts on the data dir the runtime writer just filled.
it('W0 the server process starts on a data dir holding one finished No-limits handoff', async () => {
  finishedNoLimitsHandoff();
  closeDatabase();
  writeFileSync(join(DATA_DIR, 'config.json'), JSON.stringify({ engineDiscovery: 'explicit', instances: {} }));
  const home = mkdtempSync(join(tmpdir(), 'admission-boot-'));
  mkdirSync(join(home, '.fuigo'), { recursive: true });
  writeFileSync(join(home, '.fuigo', 'auth.json'), '{}');
  const port = await freePortBlock([0, 1]);
  const child = spawn(process.execPath, [...fakeEngineImportArgs(), join(dirname(fileURLToPath(import.meta.url)), 'index.ts')], {
    cwd: join(dirname(fileURLToPath(import.meta.url)), '..'), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: DATA_DIR, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: '1', MURAGE_MODEL_PROVIDER_CONNECTIONS: '', MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: '' },
  });
  let output = '', exited = false;
  child.stdout!.on('data', chunk => { output += chunk; }); child.stderr!.on('data', chunk => { output += chunk; });
  child.on('exit', () => { exited = true; });
  let up = false;
  for (const deadline = Date.now() + 60_000; !up && !exited && Date.now() < deadline;) {
    up = await fetch(`http://127.0.0.1:${port}/api/health`).then(r => r.ok, () => false);
    if (!up) await new Promise(r => setTimeout(r, 200));
  }
  if (!exited) { child.kill('SIGTERM'); await waitForExit(child); }
  removeTempDirSync(home);
  const outcome = up ? 'started' : output.match(/RESTORE_WORK_NOT_PAUSED[^\n]*/)?.[0] ?? (exited ? 'exited: ' + output.slice(-400) : 'no health in 60s');
  expect(outcome).toBe('started');
}, 120_000);

it('W1 boot (projects.reconcileRecords) starts with one finished No-limits handoff row', () => {
  const { store } = finishedNoLimitsHandoff();
  const error = refusal(() => reconcileProjectRecords(store));
  expect(error).toBeUndefined();
});

it.each([
  ['restore preparation (restore-prep-core)', (store: Store) => prepareProjectTablesForRestore(database(), ctxOf(store))],
  ['activation check (installation-activation)', (store: Store) => assertProjectTablesPaused(database(), ctxOf(store))],
])('W2 %s accepts the finished No-limits handoff row', (_name, run) => {
  const { store } = finishedNoLimitsHandoff();
  const error = refusal(() => run(store));
  expect(error).toBeUndefined();
});

const malformed: Array<[string, (a: Record<string, unknown>) => unknown]> = [
  ['admission null', () => null],
  ['admission extra key', a => ({ ...a, scope: 'everything' })],
  ['wrong kind', a => ({ ...a, kind: 'owner-admitted' })],
  ['wrong level', a => ({ ...a, level: 'ask-first' })],
  ['admittedAt zero', a => ({ ...a, admittedAt: 0 })],
  ['principal without revision', a => ({ ...a, principal: { personId: 'p', bindingId: 'b' } })],
  ['principal extra key', a => ({ ...a, principal: { ...(a.principal as object), role: 'owner' } })],
  ['toBotId missing', a => { const { toBotId: _gone, ...rest } = a; return rest; }],
  ['requestId not a string', a => ({ ...a, requestId: 7 })],
  ['requestId empty', a => ({ ...a, requestId: '' })],
  ['fromBotId with a slash', a => ({ ...a, fromBotId: 'a/b' })],
  ['sourceThreadId with a space', a => ({ ...a, sourceThreadId: 'a b' })],
  ['toBotId with a colon', a => ({ ...a, toBotId: 'a:b' })],
];
it.each(malformed)('W3 boot still refuses a malformed admission: %s', (_name, mutate) => {
  const { store, child, stored } = finishedNoLimitsHandoff();
  database().prepare('UPDATE room_requests SET execution_audience=? WHERE id=?').run(JSON.stringify({ ...stored, admission: mutate(stored.admission as unknown as Record<string, unknown>) }), child.id);
  const error = refusal(() => reconcileProjectRecords(store));
  expect(error).toBe('RESTORE_WORK_NOT_PAUSED: room_requests');
});

it('W4 contract: every audience the runtime stores in room_requests.execution_audience passes the startup check', () => {
  const { store, stored, room } = finishedNoLimitsHandoff();
  // Each audience variant goes through the real writer, which stores only what validExecutionAudience accepts.
  const variants: Array<[string, ExecutionAudience]> = [
    ['home', { v: 1, kind: 'home', human: 'owner', rootRequestId: room.threadId }],
    ['team', { v: 1, kind: 'team', human: 'owner', team: 'fixture-team', rootRequestId: room.threadId }],
    ['project', { v: 1, kind: 'project', human: 'owner', projectId: room.id, rootRequestId: room.threadId }],
    ['home + admission', stored],
    ['team + admission', { v: 1, kind: 'team', human: 'owner', team: 'fixture-team', rootRequestId: room.threadId, admission: stored.admission }],
    ['project + admission', { v: 1, kind: 'project', human: 'owner', projectId: room.id, rootRequestId: room.threadId, admission: stored.admission }],
  ];
  for (const [name, tag] of variants) {
    expect(validExecutionAudience(tag)).toBe(true);
    insertRoomRequest(database(), { groupId: room.id, targetThreadId: room.threadId, verb: 'room_turn', fromKind: 'owner', admissionKey: 'contract-' + name, now: 4,
      lineage: { rootThreadId: room.threadId, origin: 'desktop', audienceFingerprint: 'owner', notOwnerAudience: false, unattended: false, executionAudience: tag } });
  }
  const kinds = (database().prepare('SELECT execution_audience a FROM room_requests WHERE execution_audience IS NOT NULL').all() as Array<{ a: string }>)
    .map(row => JSON.parse(row.a) as ExecutionAudience).map(a => a.kind + (a.admission ? '+admission' : ''));
  for (const kind of ['home', 'team', 'project', 'home+admission', 'team+admission', 'project+admission']) expect(kinds).toContain(kind);
  const error = refusal(() => reconcileProjectRecords(store));
  expect(error).toBeUndefined();
});
