import { privateParkTemp, parkProtocolOptions, parkFixtureMkdir, parkFixtureWrite, protectParkFixtureEntry } from '../../testing/signal-park-fixture.ts';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vitest';
import { removeTempDirSync } from '../../testing/cleanup.ts';
import { readRoutineRuns } from '../../routine-runs-journal.ts';
import { pathsFor } from './park-control.ts';
import { ParkFs } from './park-fs.ts';
import { preserveSignalForDowngrade, SignalDowngradeError } from './park-downgrade.ts';

const readFault = vi.hoisted(() => ({ file: '', secondReads: 0 }));
vi.mock('node:fs', async importOriginal => {
 const real = await importOriginal<typeof import('node:fs')>();
 return { ...real, readFileSync: ((...args: Parameters<typeof real.readFileSync>) => {
  if (args[0] === readFault.file) { readFault.secondReads++; throw new Error('second journal read failed'); }
  return Reflect.apply(real.readFileSync, real, args);
 }) as typeof real.readFileSync };
});

// A51 real-append fixture: the next journal write stops after `tear.bytes` bytes with ENOSPC, the way a full disk tears an append.
const tear = vi.hoisted(() => ({ bytes: -1 }));
vi.mock('../../counted-fs.ts', async importOriginal => {
 const real = await importOriginal<typeof import('../../counted-fs.ts')>();
 const { writeJournalPrefix } = await import('../../testing/journal-write-fixture.ts');
 return { ...real, writeSync: ((...args: unknown[]) => {
  if (tear.bytes < 0) return (real.writeSync as (...values: unknown[]) => number)(...args);
  const limit = tear.bytes; tear.bytes = -1;
  writeJournalPrefix(real.writeSync, args, limit);
  throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
 }) as typeof real.writeSync };
});
// The setup file has already loaded the journal with the real writer; a fresh instance picks up the mock (as routine-journal-crash.test.ts does).
vi.resetModules();
const { RoutineRunsJournal } = await import('../../routine-runs-journal.ts');

const roots: string[] = [];
const fence = { lease: () => 'fixture-lease', discover: () => true, host: () => 'fixture', boot: () => 'boot', uptime: () => 1 };
afterEach(() => { tear.bytes = -1; readFault.file = ''; readFault.secondReads = 0; vi.restoreAllMocks(); roots.splice(0).forEach(root => removeTempDirSync(root)); });
function put(file: string, value: unknown) {
 parkFixtureMkdir(dirname(file), { recursive: true, mode: 0o700 });
 parkFixtureWrite(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
}
function fixture(journal: string) {
 const root = privateParkTemp(join(tmpdir(), 'park-strict-journal-')); roots.push(root);
 const p = pathsFor(root), freshId = randomUUID();
 put(join(root, 'install-id.json'), { installId: randomUUID() });
 put(join(p.signal, 'auth/key'), 'FAKE-LIVE-CREDENTIAL');
 put(join(p.channel, 'connection.json'), { version: 1, connectionId: freshId, generation: 1, enabled: false, paused: false, revoking: false, binding: null, account: null });
 put(p.control, { version: 1, seq: 1, decisions: {}, child: null, replacements: [{ id: randomUUID(), phase: 'ready', oldBundles: [], connectionIds: ['old'], runIds: ['old-run'], freshId, live: null }] });
 const db = new DatabaseSync(join(root, 'messages.db'));
 try { db.exec('CREATE TABLE memory_scope_bindings (subject_type TEXT, intent TEXT)'); } finally { db.close(); }
 fs.chmodSync(join(root, 'messages.db'), 0o600);protectParkFixtureEntry(join(root, 'messages.db'));
 const file = join(root, 'events/routine-runs/old.jsonl'); put(file, journal);
 return { root, p, file, freshId };
}
const run = (status = 'cancelled', id = 'old-run') => ({ id, routineId: 'old', status, channelOrigin: { platform: 'signal', connectionId: 'old' }, eventBudget: { closed: status === 'cancelled' } });
function refused(f: ReturnType<typeof fixture>, reason: string) {
 const auth = join(f.p.signal, 'auth/key'), connection = join(f.p.channel, 'connection.json');
 const before = [auth, connection].map(file => ({ bytes: fs.readFileSync(file), ino: fs.statSync(file).ino }));
 const mutations: string[] = []; let caught: unknown;
 try { preserveSignalForDowngrade(f.root, {...parkProtocolOptions,fence, after: op => { if (['rename', 'write', 'mkdir', 'temp', 'metadata-rename'].includes(op)) mutations.push(op); } }); } catch (error) { caught = error; }
 expect(caught, 'must refuse before credential movement').toBeInstanceOf(SignalDowngradeError);
 expect(caught).toMatchObject({ code: 'SIGNAL_PRESERVATION_REQUIRED', stage: 'read-only', reason });
 expect(mutations).toEqual([]);
 for (const [i, file] of [auth, connection].entries()) { expect(fs.readFileSync(file)).toEqual(before[i]!.bytes); expect(fs.statSync(file).ino).toBe(before[i]!.ino); }
}

test('R3 RED second read fails after successful checked read: queued work still refuses', () => {
 const f = fixture(JSON.stringify(run('queued')) + '\n');
 const read = ParkFs.prototype.read; let checkedReads = 0;
 vi.spyOn(ParkFs.prototype, 'read').mockImplementation(function(this: ParkFs, file, ...args) {
  if (file === f.file && ++checkedReads > 1) throw new Error('second checked journal read failed');
  return read.call(this, file, ...args);
 });
 readFault.file = f.file;
 refused(f, 'conflict');
 expect(checkedReads).toBe(1); expect(readFault.secondReads, 'only the checked bytes may be consumed').toBe(0);
});
test('R3 RED journal beyond spread and run-count limits refuses instead of silently skipping', () => {
 const lines: string[] = [];
 for (let i = 0; i < 200_001; i++) lines.push(JSON.stringify(run('cancelled', `run-${i}`)));
 refused(fixture(lines.join('\n') + '\n'), 'bound');
}, process.platform === 'win32' ? Math.max(30_000, 150_000) : 30_000);
// q1026-smallux A51 (SIGPARK D-1, DESIGN-1019-SIGPARK-BUILD-r2.md:73,80): a non-JSON (torn) line carries no authority. Parsing goes on with
// the next line, exactly as the runtime reader does, so an unrelated torn line no longer blocks the park; a valid-JSON line of unknown shape still refuses.
function parks(f: ReturnType<typeof fixture>) {
 let parked: unknown, caught: unknown;
 try { parked = preserveSignalForDowngrade(f.root, { ...parkProtocolOptions, fence }); } catch (error) { caught = error; }
 expect(caught, 'an unrelated torn line must not block the park').toBeUndefined();
 expect(parked).toHaveProperty('signalKept');
 expect(fs.existsSync(f.p.signal)).toBe(false); expect(fs.existsSync(f.p.channel)).toBe(false);
 expect(fs.readFileSync(join(f.p.bundles, `${f.freshId}.g1/signal/auth/key`), 'utf8')).toBe('FAKE-LIVE-CREDENTIAL');
}
const torn = JSON.stringify(run('cancelled', 'torn-run')).slice(0, 37);
test('A51 W1 torn line between completed runs parks', () => {
 parks(fixture([JSON.stringify(run()), torn, JSON.stringify(run('cancelled', 'later-run'))].join('\n') + '\n'));
});
test('A51 W2 a queued Signal run after the torn line still refuses', () => {
 refused(fixture([JSON.stringify(run()), torn, JSON.stringify(run('queued', 'later-run'))].join('\n') + '\n'), 'conflict');
});
for (const line of ['{"$c":"x"}', '{"foo":1}']) test(`A51 W3 valid JSON of unknown shape ${line} still refuses`, () => {
 refused(fixture(JSON.stringify(run()) + '\n' + line + '\n'), 'unsafe');
});
test('A51 W4 torn final fragment with no trailing newline parks', () => {
 parks(fixture(JSON.stringify(run()) + '\n' + torn));
});
for (const operation of ['read', 'list'] as const) test(`R3 journal ${operation} failure refuses without credential movement`, () => {
 const f = fixture(JSON.stringify(run()) + '\n'), original = ParkFs.prototype[operation];
 vi.spyOn(ParkFs.prototype, operation).mockImplementation(function(this: ParkFs, path: string, cap?: number) {
  if (path === (operation === 'read' ? f.file : dirname(f.file))) throw new Error('journal IO failed');
  return Reflect.apply(original, this, [path, cap]);
 } as typeof original);
 refused(f, 'unsafe');
});
test('R3 RUN normal committed journal parks; tombstones, state runs and legacy overlay retain their meaning', () => {
 const f = fixture([
  JSON.stringify(run('queued', 'deleted')), JSON.stringify({ $del: 'deleted' }),
  JSON.stringify({ ...run('queued', 'uncommitted'), $c: 2 }),
  JSON.stringify({ $routine: { id: 'old' }, $gen: 'fixture', $runs: [run()] }),
 ].join('\n') + '\n');
 put(join(f.root, 'routines.json'), { runsCommit: 1, runs: [run()] });
 expect(preserveSignalForDowngrade(f.root, { fence })).toHaveProperty('signalKept');
 expect(fs.existsSync(f.p.signal)).toBe(false); expect(fs.existsSync(f.p.channel)).toBe(false);
 expect(fs.readFileSync(join(f.p.bundles, `${f.freshId}.g1/signal/auth/key`), 'utf8')).toBe('FAKE-LIVE-CREDENTIAL');
});
test('R3 RUN journal above call-stack spread limit but within count limit parks correctly', () => {
 const lines: string[] = [];
 for (let i = 0; i < 150_000; i++) lines.push(JSON.stringify(run('cancelled', `run-${i}`)));
 const f = fixture(lines.join('\n') + '\n');
 expect(preserveSignalForDowngrade(f.root, { fence })).toHaveProperty('signalKept');
 expect(fs.existsSync(f.p.signal)).toBe(false); expect(fs.existsSync(f.p.channel)).toBe(false);
}, process.platform === 'win32' ? 150_000 : 30_000);
test('R3 existing lenient reader continues to skip corrupt lines for other callers', () => {
 const f = fixture(JSON.stringify(run()) + '\n{torn\n');
 expect(readRoutineRuns(f.root)).toEqual([run()]);
});
// A51 SIGPARK item 3 (DESIGN-1019-SIGPARK-BUILD-r2.md:78-83): the torn journal is written by the runtime append path itself.
// One append tears after 37 bytes; the next append starts a fresh line, leaving the fragment between two complete lines.
function tornByAppend(later?: ReturnType<typeof run>) {
 const f = fixture('');
 put(join(f.root, 'routines.json'), { runsCommit: 0 });
 const journal = new RoutineRunsJournal(f.root);
 journal.append({ runs: [run()], routines: [], removed: [] });
 tear.bytes = 37;
 expect(() => journal.append({ runs: [run('cancelled', 'torn-run')], routines: [], removed: [] })).toThrow();
 if (later) journal.append({ runs: [later], routines: [], removed: [] });
 const lines = fs.readFileSync(f.file, 'utf8').split('\n');
 expect(lines[0]).toBe(JSON.stringify(run()));
 expect(lines[1], 'the fixture carries the torn fragment the runtime wrote').toBe(JSON.stringify(run('cancelled', 'torn-run')).slice(0, 37));
 if (later) expect(lines.slice(2)).toEqual([JSON.stringify(later), '']); else expect(lines).toHaveLength(2);
 return f;
}
test('A51 W1R a torn append followed by a completed run parks', () => {
 parks(tornByAppend(run('cancelled', 'later-run')));
});
test('A51 W2R a torn append followed by a queued Signal run still refuses', () => {
 refused(tornByAppend(run('queued', 'later-run')), 'conflict');
});
test('A51 W4R a torn final append with no later append parks', () => {
 parks(tornByAppend());
});
