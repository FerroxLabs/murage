// Assembler merge (TRUST-DESIGN-1024 s3 JOIN, s4, W10) through the real `fuigo-trust-capture.mjs merge` CLI. The tap side is the real
// POSIX shim (writeTapShim) in front of a stand-in agent; the Murage side is the real emitter (server/decision/trust-capture.ts).
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTempDirSync } from '../server/testing/cleanup.ts';
import { writeTapShim } from './fuigo-trust-capture.mjs';

const CLI = fileURLToPath(new URL('./fuigo-trust-capture.mjs', import.meta.url));
const dirs = [];
// macOS and Windows disks fold case: murage-Abc.jsonl and murage-abc.jsonl are one file there, so W-M31 'both' (two spellings side by side)
// cannot be set up and runs only where the temp folder keeps them apart (Astra r33 pre-check on 81ff2bb1be).
const FOLDS_CASE = (() => { const d = mkdtempSync(join(tmpdir(), 'trust-case-')); try { writeFileSync(join(d, 'a'), ''); return existsSync(join(d, 'A')); } finally { rmSync(d, { recursive: true, force: true }); } })();
afterEach(() => { for (const dir of dirs.splice(0)) removeTempDirSync(dir); delete process.env.MURAGE_TRUST_CAPTURE_DIR; });

// Answers initialize with its version, session/new with AGENT_SID (session/load keeps the caller's id), asks folder trust, runs the prompt.
const AGENT = `#!${process.execPath}
let held = '';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
process.stdin.on('data', chunk => {
  held += chunk;
  for (let at = held.indexOf('\\n'); at >= 0; at = held.indexOf('\\n')) {
    const msg = JSON.parse(held.slice(0, at)); held = held.slice(at + 1);
    if (msg.method === 'initialize') send({ id: msg.id, result: { agentInfo: { name: 'fuigo', version: '1.0.48' } } });
    else if (process.env.AGENT_SID === 'silent') continue;
    else if (msg.method === 'session/new' || msg.method === 'session/load') { send({ id: msg.id, result: msg.method === 'session/new' ? { sessionId: process.env.AGENT_SID } : {} }); send({ id: 'trust-1', method: '_fuigo/folder_trust/request', params: { workspace: msg.params.cwd, scope: 'configAndCommands' } }); }
  }
});
process.stdin.on('end', () => process.exit(0));
`;
const line = msg => `${JSON.stringify(msg)}\n`;
const TARGET = 'linux-x64', RECEIPT = { actor: 'owner', origin: 'owner-typed', level: 'unlimited' };

const setup = async () => {
  const root = mkdtempSync(join(tmpdir(), 'trust-merge-')); dirs.push(root);
  const real = join(root, 'agent.mjs'); writeFileSync(real, AGENT); chmodSync(real, 0o755);
  const cap = join(root, 'cap'), raw = join(root, 'raw'), dataDir = join(root, 'data'), ownerHome = join(root, 'owner'), seedHome = join(root, 'seed');
  for (const d of [cap, raw, dataDir, ownerHome, seedHome]) mkdirSync(d);
  writeFileSync(join(cap, 'CAPTURE'), '');
  writeFileSync(join(dataDir, 'folder-trust.json'), '{"folders":{}}');
  const shim = writeTapShim({ real, dir: cap, shimDir: join(root, 'bin'), dataDir, ownerHome });
  // The real emitter, switched on for this capture dir (it reads the switch once per module instance).
  process.env.MURAGE_TRUST_CAPTURE_DIR = cap;
  vi.resetModules();
  const emitter = await import('../server/decision/trust-capture.ts');
  emitter.installTrustCapture({ generation: (_thread, turn) => `gen-${turn}`, authority: () => RECEIPT }, '1.0.26');
  return { root, cap, raw, seedHome, shim, emitter };
};
/** The case driver's packet: one spec, its processes started at the given times (case-start / case-next). */
const spec = (st, id, startedAt) => writeFileSync(join(st.raw, `${TARGET}.json`), line({ schema: 3, target: TARGET, trustV3: { cases: {
  [id]: { commandMarker: 'tc-0123456789abcdef', folder: '/fixture/workspace', processes: startedAt.map((at, n) => ({ marker: `tm-${n}-0123456789abcdef`, key: '/fixture/workspace', expect: 'trust', startedAt: at })) } } } }));
const now = () => new Date().toISOString();
const tick = () => new Promise(done => setTimeout(done, 5));
/** One engine process through the shim: initialize, the session request, the trust reply; then `whileOpen(child)` and close
 * (stdin end), unless whileOpen kills it. Resolves once the tap has exited. */
const session = (st, sid, request, whileOpen = async () => {}) => new Promise(resolve => {
  const child = spawn(st.shim, ['acp'], { env: { FUIGO_HOME: st.seedHome, AGENT_SID: sid }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', fired = false, killed = false;
  child.stdout.on('data', async chunk => {
    out += chunk;
    if (!fired && out.includes('trust-1')) {
      fired = true;
      child.stdin.write(line({ id: 'trust-1', result: { outcome: 'trust', scope: 'configAndCommands', duration: 'process' } }));
      killed = (await whileOpen(child, out)) === 'killed';
      if (!killed) child.stdin.end();
    }
  });
  child.on('close', (code, signal) => resolve({ signal, out }));
  child.stdin.write(line({ id: 0, method: 'initialize', params: {} }) + line(request));
});
const NEW = { id: 1, method: 'session/new', params: { cwd: '/fixture/workspace' } };
const LOAD = sid => ({ id: 1, method: 'session/load', params: { cwd: '/fixture/workspace', sessionId: sid } });
const processLine = (st, sid, turnId, prewarm = false) => st.emitter.trustCaptureProcess({ sessionId: sid, instanceId: 'inst-1', threadId: 'thread-1', turnId, prewarm, reused: false,
  cwd: '/fixture/workspace', method: 'session/new', key: '/fixture/workspace', home: st.seedHome, destination: 'local', providerRouted: false, managedDesk: false });
const merge = (st, id) => spawnSync(process.execPath, [CLI, 'merge', '--raw', st.raw, '--target', TARGET, '--case', id, '--dir', st.cap], { encoding: 'utf8' });
const packet = (st, id) => JSON.parse(readFileSync(join(st.raw, `${TARGET}.json`), 'utf8')).trustV3.cases[id];
const inPacket = (st, name) => readFileSync(join(st.raw, TARGET, name));
const tapFile = (st, suffix) => readdirSync(st.cap).filter(n => n.startsWith('proc-') && n.endsWith(suffix));

describe('W-M1 merge fills one case process from its tap files and its emitter process line', () => {
  it('observation carries the emitter identity, initialize version, turn counts; authority, stores and transcript are copied', async () => {
    const st = await setup();
    spec(st, 'picked-primary', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => {
      await tick(); processLine(st, 'sess-A', 'turn-1'); writeFileSync(join(st.root, 'data', 'folder-trust.json'), '{"folders":{"Z":1}}');
      st.emitter.trustCaptureCard('thread-1', 'turn-1', 'req-1'); st.emitter.trustCaptureCard('thread-1', 'turn-0', 'req-0');
      st.emitter.trustCaptureNotice('thread-1', 'turn-1', 'trusted folder: x'); st.emitter.trustCaptureTurnEnd('thread-1', 'turn-1', true, 'end_turn');
    });
    const run = merge(st, 'picked-primary');
    const proc = packet(st, 'picked-primary').processes[0];
    expect(proc.observation, `the process has a merged observation (${run.stderr.trim()})`).toBeTypeOf('string');
    const observed = JSON.parse(inPacket(st, proc.observation)), tapObserved = JSON.parse(readFileSync(join(st.cap, tapFile(st, '.observation.json')[0]), 'utf8'));
    expect([observed.instanceId, observed.threadId, observed.turnId, observed.generation, observed.key, observed.home], 'identity from the emitter process line').toEqual(['inst-1', 'thread-1', 'turn-1', 'gen-turn-1', '/fixture/workspace', st.seedHome]);
    expect([observed.pid, observed.createdAt, observed.exitedAt, observed.cwd, observed.version], 'tap facts kept, version from initialize').toEqual([tapObserved.pid, tapObserved.createdAt, tapObserved.exitedAt, '/fixture/workspace', '1.0.48']);
    expect([observed.cards, observed.successNotices], 'cards and trusted notices of this turn only').toEqual([1, 1]);
    expect(proc.authority && JSON.parse(inPacket(st, proc.authority)), 'authority receipt = the emitter receipt').toEqual({ source: 'decision-host', instanceId: 'inst-1', threadId: 'thread-1', generation: 'gen-turn-1', turnId: 'turn-1', ...RECEIPT });
    expect(['murage', 'own', 'seed'].map(k => [proc.stores?.[k]?.processId, proc.stores?.[k]?.path, typeof proc.stores?.[k]?.before, typeof proc.stores?.[k]?.after]), 'stores bound to the process, source path dropped').toEqual(Array(3).fill([`${observed.pid}:${observed.createdAt}`, undefined, 'string', 'string']));
    expect(inPacket(st, proc.stores.murage.after).toString(), 'murage after = the close bytes, not before').toBe('{"folders":{"Z":1}}');
    expect([inPacket(st, proc.transcript).equals(readFileSync(join(st.cap, tapFile(st, '.jsonl')[0]))), inPacket(st, proc.capture).equals(readFileSync(join(st.cap, readdirSync(st.cap).find(n => n.startsWith('murage-'))))), proc.marker], 'transcript, capture and the driver fields').toEqual([true, true, 'tm-0-0123456789abcdef']);
  });
});

describe('W10 merge refuses a case it cannot join exactly (TRUST-DESIGN-1024 s3 JOIN)', () => {
  it('W-M2 two engine sessions in one process window refuse the case', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    await session(st, 'sess-B', NEW, async () => { await tick(); processLine(st, 'sess-B', 'turn-2'); });
    const run = merge(st, 'unpicked');
    expect(run.stderr, 'refused: two sessions in the window').toMatch(/process 1: 2 engine sessions started in its window/);
    expect(packet(st, 'unpicked').processes[0].observation, 'nothing merged').toBeUndefined();
  });
  it('W-M3 a tap session with no emitter process line refuses the case', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW);
    const run = merge(st, 'unpicked');
    expect(run.stderr, 'refused: no process line').toMatch(/process 1: 0 emitter process lines join/);
  });
  it('W-M4 one tap session matched by two process lines refuses the case', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-0', true); processLine(st, 'sess-A', 'turn-1'); });
    const run = merge(st, 'unpicked');
    expect(run.stderr, 'refused: two lines join one tap').toMatch(/process 1: 2 emitter process lines join/);
  });
  it('W-M5 session/load reusing the id in a second process joins the later process; nextInvocationAt is the next tap start', async () => {
    const st = await setup();
    const first = now(); await tick();
    await session(st, 'sess-S', NEW, async () => { await tick(); processLine(st, 'sess-S', 'turn-1'); });
    await tick(); const second = now(); await tick();
    await session(st, 'sess-S', LOAD('sess-S'), async () => { await tick(); processLine(st, 'sess-S', 'turn-2'); });
    spec(st, 'session-load', [first, second]);
    const run = merge(st, 'session-load');
    const procs = packet(st, 'session-load').processes;
    expect(procs.map(p => p.observation && JSON.parse(inPacket(st, p.observation)).turnId), `each process joins its own line (${run.stderr.trim()})`).toEqual(['turn-1', 'turn-2']);
    // One Murage process wrote both lines: one shared capture copy, since the release gate refuses two listed files with the same bytes.
    expect(new Set(procs.map(p => p.capture)).size, 'both processes name one capture copy').toBe(1);
    const [old, fresh] = procs.map(p => JSON.parse(inPacket(st, p.observation)));
    expect([old.nextInvocationAt, fresh.nextInvocationAt], 'the first process ends before the next tap start').toEqual([fresh.createdAt, undefined]);
  });
  it('W-M6 a killed tap takes exitedAt from the emitter exit line of its session', async () => {
    const st = await setup();
    spec(st, 'stop', [now()]); await tick();
    let agentPid;
    const killed = await session(st, 'sess-K', NEW, async (child, out) => {
      await tick(); processLine(st, 'sess-K', 'turn-1');
      agentPid = JSON.parse(readFileSync(join(st.cap, tapFile(st, '.observation.json')[0]), 'utf8')).pid;
      child.kill('SIGKILL'); return 'killed';
    });
    try { process.kill(agentPid, 'SIGKILL'); } catch { /* already gone */ }
    expect(killed.signal, 'the tap was killed before close').toBe('SIGKILL');
    st.emitter.trustCaptureExit('sess-K', null, 'SIGKILL');
    const exitLine = readFileSync(join(st.cap, readdirSync(st.cap).find(n => n.startsWith('murage-'))), 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(l => l.kind === 'exit');
    const run = merge(st, 'stop');
    const proc = packet(st, 'stop').processes[0];
    expect(proc.observation, `merged (${run.stderr.trim()})`).toBeTypeOf('string');
    const observed = JSON.parse(inPacket(st, proc.observation));
    expect([observed.exitedAt, observed.exitSignal], 'exit from the emitter exit line').toEqual([exitLine.at, 'SIGKILL']);
  });
});


describe('merge attribution and JOIN edges (self-review r24)', () => {
  it('W-M7 two taps answering the session at the same instant leave the line unmatched: the case is refused', async () => {
    const st = await setup();
    const first = now(); await tick();
    await session(st, 'sess-S', NEW, async () => { await tick(); processLine(st, 'sess-S', 'turn-1'); });
    await tick(); const second = now(); await tick();
    await session(st, 'sess-S', LOAD('sess-S'), async () => { await tick(); processLine(st, 'sess-S', 'turn-2'); });
    spec(st, 'session-load', [first, second]);
    // A tie on the host clock (same millisecond) is rare live; the fixture sets the second answer's stamp to the first one's.
    const [a, b] = tapFile(st, '.observation.json').map(n => n.replace('.observation.json', '.jsonl'))
      .sort((x, y) => JSON.parse(readFileSync(join(st.cap, x.replace('.jsonl', '.observation.json')), 'utf8')).createdAt.localeCompare(JSON.parse(readFileSync(join(st.cap, y.replace('.jsonl', '.observation.json')), 'utf8')).createdAt));
    const recs = n => readFileSync(join(st.cap, n), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const answerT = recs(a).find(r => r.dir === 'out' && r.msg.id === 1).t;
    writeFileSync(join(st.cap, b), recs(b).map(r => line(r.dir === 'out' && r.msg.id === 1 ? { ...r, t: answerT } : r)).join(''));
    const run = merge(st, 'session-load');
    expect(run.stderr, 'refused: a tied line joins neither tap').toMatch(/process 1: 0 emitter process lines join/);
  });
  it('W-M8 stop, seed, notices and the unreadable-authority read are taken for this turn only', async () => {
    const st = await setup();
    spec(st, 'stop', [now()]); await tick();
    const read = '/fixture/data/folder-trust.json';
    st.emitter.trustCaptureAuthorityRead(read, 'record-invalid');
    await session(st, 'sess-A', NEW, async () => {
      await tick(); processLine(st, 'sess-A', 'turn-1');
      st.emitter.trustCaptureStop('thread-1', 'turn-0'); st.emitter.trustCaptureSeed('thread-1', 'turn-0', true, 3);
      st.emitter.trustCaptureNotice('thread-1', 'turn-0', 'trusted folder: x'); st.emitter.trustCaptureNotice('thread-1', 'turn-1', 'withheld: x');
      await tick(); st.emitter.trustCaptureStop('thread-1', 'turn-1'); st.emitter.trustCaptureSeed('thread-1', 'turn-1', false, 1025);
      st.emitter.trustCaptureAuthorityRead(read, 'folders-invalid');
    });
    const run = merge(st, 'stop');
    const proc = packet(st, 'stop').processes[0];
    expect(proc.observation, `merged (${run.stderr.trim()})`).toBeTypeOf('string');
    const observed = JSON.parse(inPacket(st, proc.observation));
    const lines = inPacket(st, proc.capture).toString('utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(observed.stoppedAt, 'the stop of this turn').toBe(lines.find(l => l.kind === 'stop' && l.turnId === 'turn-1').at);
    expect(observed.seedProjection, 'the seed of this turn').toEqual({ complete: false, rejectCount: 1025 });
    expect(observed.authorityRead, 'the last unreadable read before the process line').toEqual({ path: read, error: 'record-invalid' });
    expect(observed.successNotices, 'neither another turn\'s trusted chip nor this turn\'s withheld chip counts').toBe(0);
  });
  it('W-M9 a killed tap with no exit line of its own never takes the exit of the next process of the session', async () => {
    const st = await setup();
    const first = now(); await tick();
    let agentPid;
    await session(st, 'sess-S', NEW, async child => {
      await tick(); processLine(st, 'sess-S', 'turn-1');
      agentPid = JSON.parse(readFileSync(join(st.cap, tapFile(st, '.observation.json')[0]), 'utf8')).pid;
      child.kill('SIGKILL'); return 'killed';
    });
    try { process.kill(agentPid, 'SIGKILL'); } catch { /* already gone */ }
    await tick(); const second = now(); await tick();
    await session(st, 'sess-S', LOAD('sess-S'), async () => { await tick(); processLine(st, 'sess-S', 'turn-2'); });
    st.emitter.trustCaptureExit('sess-S', 0, null);
    spec(st, 'session-load', [first, second]);
    const run = merge(st, 'session-load');
    const procs = packet(st, 'session-load').processes;
    expect(procs.map(p => typeof p.observation), `both merged (${run.stderr.trim()})`).toEqual(['string', 'string']);
    expect(JSON.parse(inPacket(st, procs[0].observation)).exitedAt, 'the killed first process stays without an exit').toBeUndefined();
  });
});

describe('merge W10 refusals (Astra r24 pass 1)', () => {
  it('W-M10 a tap that asked for a session and was stopped before the answer refuses the case; it is never skipped', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    const child = spawn(st.shim, ['acp'], { env: { FUIGO_HOME: st.seedHome, AGENT_SID: 'silent' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = new Promise(done => child.on('close', (code, signal) => done(signal)));
    child.stdin.write(line({ id: 0, method: 'initialize', params: {} }) + line(NEW));
    const asked = () => tapFile(st, '.jsonl').some(n => readFileSync(join(st.cap, n), 'utf8').includes('session/new'));
    await new Promise(done => { const wait = () => (asked() ? done() : setTimeout(wait, 20)); wait(); });
    child.kill('SIGKILL');
    expect(await closed, 'the unanswered tap was killed').toBe('SIGKILL');
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    const run = merge(st, 'unpicked');
    expect(run.stderr, 'refused: the stopped session counts in the window').toMatch(/process 1: 2 engine sessions started in its window/);
  });
  it('W-M11 a decided line with no registered request refuses the case', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => {
      await tick(); processLine(st, 'sess-A', 'turn-1');
      st.emitter.trustCaptureObservation({ type: 'decided', requestKey: 'rk-orphan', kind: 'refuse' });
      st.emitter.trustCaptureTurnEnd('thread-1', 'turn-1', true, 'end_turn');
    });
    const run = merge(st, 'unpicked');
    expect(run.stderr, 'refused: orphan decided').toMatch(/a decided line has no registered request/);
  });
});

describe('merge W10 unmatched and send-stamped lines (Astra r24 pass 2)', () => {
  it('W-M12 a process line in the window that joins no tap refuses the case, next to a valid pair', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); processLine(st, 'sess-ghost', 'turn-9'); });
    const run = merge(st, 'unpicked');
    expect(run.stderr, 'refused: a stray line').toMatch(/process 1: 1 emitter process line\(s\) in its window join no engine session/);
  });
  it('W-M13 a session/load process line stamped at SEND joins the old process and the case is refused', async () => {
    const st = await setup();
    const first = now(); await tick();
    await session(st, 'sess-S', NEW, async () => { await tick(); processLine(st, 'sess-S', 'turn-1'); });
    await tick(); const second = now(); await tick();
    // The emitter mutant of design W10: the second line is written before the engine answered session/load.
    processLine(st, 'sess-S', 'turn-2'); await tick();
    await session(st, 'sess-S', LOAD('sess-S'));
    spec(st, 'session-load', [first, second]);
    const run = merge(st, 'session-load');
    expect(run.stderr, 'refused: both lines join the first process').toMatch(/process 1: 2 emitter process lines join/);
  });
});

it('W-M14 a process line with an unreadable time refuses the case, next to a valid pair (Astra r24 pass 3)', async () => {
  const st = await setup();
  spec(st, 'unpicked', [now()]); await tick();
  await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); processLine(st, 'sess-ghost', 'turn-9'); });
  // The real emitter always stamps a valid time; the fixture breaks the stray line's stamp.
  const file = join(st.cap, readdirSync(st.cap).find(n => n.startsWith('murage-')));
  writeFileSync(file, readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)).map(l => line(l.sessionId === 'sess-ghost' ? { ...l, at: 'not-a-time' } : l)).join(''));
  const run = merge(st, 'unpicked');
  expect(run.stderr, 'refused: unreadable time').toMatch(/an emitter process line has no readable time/);
});

/** case-start of a further case in the same row (the driver keeps every other case, merged or not). */
const addCase = (st, id, startedAt) => {
  const file = join(st.raw, `${TARGET}.json`), row = JSON.parse(readFileSync(file, 'utf8'));
  row.trustV3.cases[id] = { commandMarker: 'tc-fedcba9876543210', folder: '/fixture/workspace', processes: startedAt.map((at, n) => ({ marker: `tm-${n}-fedcba9876543210`, key: '/fixture/workspace', expect: 'trust', startedAt: at })) };
  writeFileSync(file, line(row));
};

describe('merge windows end at the next case start (Astra r24 :20388)', () => {
  it('W-M15 merging a case after a later case ran in the same capture dir still merges it', async () => {
    const st = await setup();
    spec(st, 'picked-primary', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    // Merged only after the later case ran (no case-end stamp yet): the later case's start ends this case's last window.
    await tick(); addCase(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-B', NEW, async () => { await tick(); processLine(st, 'sess-B', 'turn-2'); });
    const run = merge(st, 'picked-primary');
    expect(run.stderr, 'the later case is outside the last window').toBe('');
    const proc = packet(st, 'picked-primary').processes[0];
    expect(proc.observation && JSON.parse(inPacket(st, proc.observation)).turnId, 'still its own tap and line').toBe('turn-1');
  });
  it('W-M16 a process line before the first case start that joins no tap refuses the case', async () => {
    const st = await setup();
    processLine(st, 'sess-ghost', 'turn-9'); await tick();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    const run = merge(st, 'unpicked');
    expect(run.stderr, 'refused: a stray line in no case window').toMatch(/1 emitter process line\(s\) before the first case start join no engine session/);
  });
  it('W-M20 a prewarm session before the first case start, joined to its own line, does not refuse the case', async () => {
    const st = await setup();
    await session(st, 'sess-W', NEW, async () => { await tick(); processLine(st, 'sess-W', 'turn-0', true); });
    await tick(); spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    const run = merge(st, 'unpicked');
    expect([run.stderr, typeof packet(st, 'unpicked').processes[0].observation], 'merged: the earlier line has its own tap').toEqual(['', 'string']);
  });
});

it('W-M17 a tap observation with an unreadable createdAt refuses the case, next to a valid pair (Fable r24 Medium 1)', async () => {
  const st = await setup();
  spec(st, 'unpicked', [now()]); await tick();
  await session(st, 'sess-B', NEW);
  // The real tap always stamps createdAt at spawn; the fixture breaks the first tap's stamp.
  const broken = join(st.cap, tapFile(st, '.observation.json')[0]);
  writeFileSync(broken, JSON.stringify({ ...JSON.parse(readFileSync(broken, 'utf8')), createdAt: 'not-a-time' }));
  await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
  const run = merge(st, 'unpicked');
  expect(run.stderr, 'refused: a tap with no readable start').toMatch(/a tap observation has no readable createdAt/);
});

describe('merge lock and re-merge cleanup (Fable r24 Medium 2)', () => {
  it('W-M18 a held case-driver lock refuses the merge untouched; a merge removes its own lock', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    const lock = join(st.raw, '.case-driver.lock');
    writeFileSync(lock, '');
    const held = merge(st, 'unpicked');
    expect(held.stderr, 'refused: the lock is held').toMatch(/a case-driver run holds/);
    expect([packet(st, 'unpicked').processes[0].observation, readdirSync(st.raw).includes('.case-driver.lock')], 'packet untouched, the other run keeps its lock').toEqual([undefined, true]);
    rmSync(lock);
    expect([merge(st, 'unpicked').stderr, typeof packet(st, 'unpicked').processes[0].observation, readdirSync(st.raw).includes('.case-driver.lock')], 'merged, lock released').toEqual(['', 'string', false]);
  });
  it('W-M19 a re-merge removes what an earlier merge wrote for this case and keeps other cases files', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    // Left by an earlier merge: this case's second process (a run with more processes) and another case's first.
    mkdirSync(join(st.raw, TARGET));
    for (const name of ['unpicked-p2.transcript.jsonl', 'picked-primary-p1.transcript.jsonl']) writeFileSync(join(st.raw, TARGET, name), '');
    const run = merge(st, 'unpicked'), left = readdirSync(join(st.raw, TARGET));
    expect([run.stderr, packet(st, 'unpicked').processes[0].transcript, left.includes('unpicked-p2.transcript.jsonl')], 'merged; the stale file of this case is gone').toEqual(['', 'unpicked-m1-p1.transcript.jsonl', false]);
    expect(left.includes('picked-primary-p1.transcript.jsonl'), 'another case keeps its file').toBe(true);
  });
});

describe('a re-merge never loses the earlier merge (Astra r25 pass 1, ASTRA :20480)', () => {
  it('W-M21 a refused re-merge leaves the earlier merged files and the row pointing at them', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    expect(merge(st, 'unpicked').stderr, 'first merge').toBe('');
    // The fixture breaks a capture file the re-merge reads only after the earlier merge was written.
    writeFileSync(join(st.cap, tapFile(st, '.stores.json')[0]), 'not json');
    expect(merge(st, 'unpicked').stderr, 'the re-merge is refused').toMatch(/stores\.json is unreadable/);
    const proc = packet(st, 'unpicked').processes[0];
    expect([proc.observation, proc.transcript, proc.authority, ...['murage', 'own', 'seed'].flatMap(k => [proc.stores?.[k]?.before, proc.stores?.[k]?.after])].filter(n => !(typeof n === 'string' && existsSync(join(st.raw, TARGET, n)))), 'every file of the earlier merge is still there').toEqual([]);
  });
  it('W-M22 re-merging a case after a later case was run again still merges it', async () => {
    const st = await setup();
    spec(st, 'picked-primary', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    expect(merge(st, 'picked-primary').stderr, 'first merge, right after close-case').toBe('');
    await tick(); addCase(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-B', NEW, async () => { await tick(); processLine(st, 'sess-B', 'turn-2'); });
    // case-start again replaces the later case's processes: its first start is gone from the row, its tap stays in the dir.
    await tick(); addCase(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-C', NEW, async () => { await tick(); processLine(st, 'sess-C', 'turn-3'); });
    const run = merge(st, 'picked-primary');
    expect(run.stderr, 'the old attempt of the later case is outside the window').toBe('');
    const proc = packet(st, 'picked-primary').processes[0];
    expect(proc.observation && JSON.parse(inPacket(st, proc.observation)).turnId, 'still its own tap and line').toBe('turn-1');
  });
  it('W-M23 a capture file that cannot be read (a store snapshot that is a directory) refuses the re-merge before any earlier file is removed', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    expect(merge(st, 'unpicked').stderr, 'first merge').toBe('');
    const snapshot = join(st.cap, JSON.parse(readFileSync(join(st.cap, tapFile(st, '.stores.json')[0]), 'utf8')).murage.after);
    rmSync(snapshot); mkdirSync(snapshot);
    const run = merge(st, 'unpicked'), proc = packet(st, 'unpicked').processes[0];
    expect([proc.observation, proc.transcript, proc.authority, ...['murage', 'own', 'seed'].flatMap(k => [proc.stores?.[k]?.before, proc.stores?.[k]?.after])].filter(n => !(typeof n === 'string' && existsSync(join(st.raw, TARGET, n)))), 'every file of the earlier merge is still there').toEqual([]);
    expect(run.stderr, 'the re-merge is refused').toMatch(/is unreadable/);
  });
});

/** Every file the row names for the case's first process, with its bytes (MISSING when gone); ROW when the row is unreadable. */
const named = proc => [proc.observation, proc.transcript, proc.capture, proc.authority, ...['murage', 'own', 'seed'].flatMap(k => [proc.stores?.[k]?.before, proc.stores?.[k]?.after])].filter(n => typeof n === 'string');
const merged = (st, id) => {
  let proc;
  try { proc = packet(st, id).processes[0]; } catch { return 'ROW UNREADABLE'; }
  return Object.fromEntries(named(proc).map(n => [n, existsSync(join(st.raw, TARGET, n)) ? inPacket(st, n).toString('base64') : 'MISSING']));
};
const caseFiles = (st, id) => readdirSync(join(st.raw, TARGET)).filter(n => n.startsWith(`${id}-`)).sort();
/** The real merge CLI under a file-size limit of `blocks` (sh ulimit -f): a write past it fails with EFBIG (node ignores SIGXFSZ),
 * the error a full disk (ENOSPC) gives on the same writeFileSync. */
const limitedMerge = (st, id, blocks) => spawnSync('/bin/sh', ['-c', `trap '' XFSZ; ulimit -f ${blocks} && exec "$0" "$@"`,
  process.execPath, CLI, 'merge', '--raw', st.raw, '--target', TARGET, '--case', id, '--dir', st.cap], { encoding: 'utf8' });
/** The real merge CLI killed (SIGKILL, no handler runs) as it starts its second write into the target folder: a crash midway. */
const KILL = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const write = fs.writeFileSync; let n = 0;
fs.writeFileSync = (file, ...rest) => { if (String(file).includes('/${TARGET}/') && ++n === 2) process.kill(process.pid, 'SIGKILL'); return write(file, ...rest); };
syncBuiltinESMExports();`;
const killedMerge = (st, id) => spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(KILL)}`, CLI, 'merge', '--raw', st.raw, '--target', TARGET, '--case', id, '--dir', st.cap], { encoding: 'utf8' });

describe('W-M24 an I/O failure while a re-merge writes never loses the earlier merge (ASTRA :20574)', () => {
  // kill: killed at its second file. error: a case file is larger than the limit. capture: the case files fit, the grown emitter file does not. row: every case file fits, the row (padded by another case) does not.
  it.each([['case file, process killed', 'kill'], ['case file, write error', 'error'], ['row file, write error', 'row'], ['shared capture copy, write error', 'capture']])('W-M24 %s', async (_name, mode) => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    // A 4 KB field in the request the tap records makes the transcript larger than the limit.
    await session(st, 'sess-A', { ...NEW, params: { ...NEW.params, _meta: { pad: 'x'.repeat(4096) } } }, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    expect(merge(st, 'unpicked').stderr, 'first merge').toBe('');
    const before = merged(st, 'unpicked'), largest = Math.max(...Object.values(before).map(b => Buffer.from(b, 'base64').length));
    // ulimit -f counts 512- or 1024-byte blocks by shell; both bounds are kept on the right side of each file.
    let blocks = 1;
    if (mode === 'row' || mode === 'capture') blocks = Math.ceil((largest + 1024) / 512);
    if (mode === 'capture') {
      // The emitter only appends: other-turn lines grow the file the re-merge copies past the limit; the copy the row names must stay whole.
      const emitted = join(st.cap, readdirSync(st.cap).find(n => n.startsWith('murage-')));
      while (statSync(emitted).size <= blocks * 1024 + 4096) st.emitter.trustCaptureNotice('thread-9', 'turn-9', 'other turn');
    }
    if (mode === 'row') {
      const row = JSON.parse(readFileSync(join(st.raw, `${TARGET}.json`), 'utf8'));
      row.trustV3.cases['unknown-key'] = { folder: 'x'.repeat(blocks * 1024 + 4096), processes: [] };
      writeFileSync(join(st.raw, `${TARGET}.json`), `${JSON.stringify(row, null, 2)}\n`);
    }
    expect([Object.keys(before).length >= 9, mode === 'row' || largest > 1024], 'the earlier merge has every file, one larger than the limit').toEqual([true, true]);
    const run = mode === 'kill' ? killedMerge(st, 'unpicked') : limitedMerge(st, 'unpicked', blocks);
    expect(merged(st, 'unpicked'), `the row names the earlier merge, each file with its earlier bytes (${run.signal ?? run.stderr.trim()})`).toEqual(before);
    expect([mode === 'kill' ? run.signal : run.status !== 0, mode === 'kill' || [caseFiles(st, 'unpicked').length, readdirSync(st.raw).filter(n => n.endsWith('.merge-tmp')).length].join() === `${Object.keys(before).filter(n => n.startsWith('unpicked-')).length},0`], 'the merge fails (killed) and a failed write leaves only the earlier files').toEqual([mode === 'kill' ? 'SIGKILL' : true, true]);
    // A killed merge never releases the case-driver lock: it refuses every later run until the operator removes it (D-r26-2).
    if (mode === 'kill') { expect(existsSync(join(st.raw, '.case-driver.lock')), 'the killed merge left the lock held').toBe(true); rmSync(join(st.raw, '.case-driver.lock')); }
    const again = merge(st, 'unpicked');
    expect([again.stderr, caseFiles(st, 'unpicked')], 'the next merge commits and leaves only the files its row names').toEqual(['', named(packet(st, 'unpicked').processes[0]).filter(n => n.startsWith('unpicked-')).sort()]);
  });
});

/** A writer still appending to a capture-dir file (TAIL_FILE) while the merge runs: right after the merge's first read of it, half a
 * line lands at its end. The merge's own code runs unchanged; only the moment of the concurrent append is pinned. */
const TAIL = '{"kind":"notice","threadId":"thread-9","turnId":"tu';
const APPEND = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const read = fs.readFileSync; let done = false;
fs.readFileSync = (file, ...rest) => { const bytes = read(file, ...rest); if (!done && String(file).endsWith('/' + process.env.TAIL_FILE)) { done = true; fs.appendFileSync(file, ${JSON.stringify(TAIL)}); } return bytes; };
syncBuiltinESMExports();`;
const appendingMerge = (st, id, file, blocks) => spawnSync('/bin/sh', ['-c', `trap '' XFSZ; ${blocks ? `ulimit -f ${blocks} && ` : ''}exec "$0" "$@"`,
  process.execPath, '--import', `data:text/javascript,${encodeURIComponent(APPEND)}`, CLI, 'merge', '--raw', st.raw, '--target', TARGET, '--case', id, '--dir', st.cap],
  { encoding: 'utf8', env: { ...process.env, TAIL_FILE: file } });

describe('W-M25 a copy in the packet is the bytes the merge parsed, never a later read of a file still being written (ASTRA :20634)', () => {
  // capture / transcript: a first merge while the emitter / the tap appends. row: a re-merge after the emitter grew, its row write fails;
  // the earlier row keeps its capture copy byte for byte (ASTRA :20719 replaced D-r27-2, which let it name the newer copy; W-M27).
  it.each([['emitter capture, first merge', 'capture'], ['tap transcript, first merge', 'transcript'], ['emitter capture, re-merge whose row write fails', 'row']])('W-M25 %s', async (_name, mode) => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    const emitted = readdirSync(st.cap).find(n => n.startsWith('murage-')), transcript = tapFile(st, '.jsonl')[0];
    let blocks = 0, earlier;
    if (mode === 'row') {
      expect(merge(st, 'unpicked').stderr, 'first merge').toBe('');
      earlier = inPacket(st, packet(st, 'unpicked').processes[0].capture).toString('utf8');
      st.emitter.trustCaptureNotice('thread-9', 'turn-9', 'other turn');
      const row = JSON.parse(readFileSync(join(st.raw, `${TARGET}.json`), 'utf8'));
      blocks = Math.ceil((Math.max(...readdirSync(join(st.raw, TARGET)).map(n => statSync(join(st.raw, TARGET, n)).size)) + statSync(join(st.cap, emitted)).size + 1024) / 512);
      row.trustV3.cases['unknown-key'] = { folder: 'x'.repeat(blocks * 1024 + 4096), processes: [] };
      writeFileSync(join(st.raw, `${TARGET}.json`), `${JSON.stringify(row, null, 2)}\n`);
    }
    const run = appendingMerge(st, 'unpicked', mode === 'transcript' ? transcript : emitted, blocks);
    expect(readFileSync(join(st.cap, mode === 'transcript' ? transcript : emitted), 'utf8').endsWith(TAIL), `the writer appended mid-merge (${run.stderr.trim()})`).toBe(true);
    // What the checker reads (fuigo-trust-evidence-v3.mjs:129, :86): each copy the row names is its source without the half line.
    const proc = packet(st, 'unpicked').processes[0], source = name => readFileSync(join(st.cap, name), 'utf8').replace(TAIL, '');
    expect([inPacket(st, proc.capture).toString('utf8'), inPacket(st, proc.transcript).toString('utf8')], 'each copy the row names is the bytes the merge parsed').toEqual([mode === 'row' ? earlier : source(emitted), source(transcript)]);
    expect(mode === 'row' ? run.status !== 0 : run.status === 0, `the merge ${mode === 'row' ? 'fails at the row' : 'commits'}`).toBe(true);
  });
});

/** The real merge CLI while the writer still runs: right after the merge's first read of the file `pattern` names, a cut line (no
 * newline yet) is appended to it, as an emitter or tap mid-write leaves it. `blocks` is a file-size limit, as in limitedMerge. */
const CUT = '{"kind":"notice","threadId":"thread-9","tu';
const appendAfterRead = pattern => `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const read = fs.readFileSync; let done = false;
fs.readFileSync = (file, ...rest) => { const bytes = read(file, ...rest); if (!done && ${pattern}.test(String(file).split('/').pop())) { done = true; fs.appendFileSync(file, ${JSON.stringify(CUT)}); } return bytes; };
syncBuiltinESMExports();`;
const cutMerge = (st, id, pattern, blocks) => spawnSync('/bin/sh', ['-c', `trap '' XFSZ; ulimit -f ${blocks} && exec "$0" "$@"`,
  process.execPath, '--import', `data:text/javascript,${encodeURIComponent(appendAfterRead(pattern))}`, CLI, 'merge', '--raw', st.raw, '--target', TARGET, '--case', id, '--dir', st.cap], { encoding: 'utf8' });

describe('W-M26 a merge copies the bytes it parsed: a line appended after the parse never reaches a copy (ASTRA :20634; trustcases r29 6100a952c6)', () => {
  // capture/transcript: a whole line is written after the first merge, then the re-merge commits; its copy holds the bytes it
  // parsed (the new line, never the cut one), so a re-merge that keeps the earlier copy fails too. row: the re-merge fails at the row (padded by
  // another case), after the shared capture was renamed into place; the earlier row's files keep their bytes.
  it.each([['emitter capture, the merge commits', /^murage-.*\.jsonl$/, 'capture'], ['tap transcript, the merge commits', /^proc-.*\.jsonl$/, 'transcript'],
    ['emitter capture, the row write fails', /^murage-.*\.jsonl$/, 'row']])('W-M26 %s', async (_name, pattern, mode) => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    expect(merge(st, 'unpicked').stderr, 'first merge').toBe('');
    const before = merged(st, 'unpicked'), source = join(st.cap, readdirSync(st.cap).find(n => pattern.test(n)));
    if (mode === 'capture') st.emitter.trustCaptureNotice('thread-9', 'turn-9', 'other turn');
    if (mode === 'transcript') appendFileSync(source, line({ dir: 'in', seq: 999, msg: { jsonrpc: '2.0', method: 'other/notice' } }));
    const parsed = readFileSync(source);
    let blocks = 'unlimited';
    if (mode === 'row') {
      blocks = Math.ceil((Math.max(...Object.values(before).map(b => Buffer.from(b, 'base64').length)) + 1024) / 512);
      const row = JSON.parse(readFileSync(join(st.raw, `${TARGET}.json`), 'utf8'));
      row.trustV3.cases['unknown-key'] = { folder: 'x'.repeat(blocks * 1024 + 4096), processes: [] };
      writeFileSync(join(st.raw, `${TARGET}.json`), `${JSON.stringify(row, null, 2)}\n`);
    }
    const run = cutMerge(st, 'unpicked', pattern, blocks);
    const copy = mode === 'row' ? merged(st, 'unpicked') : (name => existsSync(join(st.raw, TARGET, name)) ? inPacket(st, name) : 'MISSING')(packet(st, 'unpicked').processes[0][mode]);
    expect([run.status !== 0, copy], `the copy holds the parsed bytes, never the cut line (${run.stderr.trim()})`).toEqual([mode === 'row', mode === 'row' ? before : parsed]);
  });
});

/** The real merge CLI killed (SIGKILL) right after it writes or renames an emitter capture copy into the target folder, before the row commits. */
const KILL_CAPTURE = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const write = fs.writeFileSync, rename = fs.renameSync;
fs.writeFileSync = (file, ...rest) => { const r = write(file, ...rest); if (String(file).includes('/${TARGET}/murage-')) process.kill(process.pid, 'SIGKILL'); return r; };
fs.renameSync = (from, to) => { const r = rename(from, to); if (String(to).includes('/${TARGET}/murage-')) process.kill(process.pid, 'SIGKILL'); return r; };
syncBuiltinESMExports();`;
const captureKilledMerge = (st, id) => spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(KILL_CAPTURE)}`, CLI, 'merge', '--raw', st.raw, '--target', TARGET, '--case', id, '--dir', st.cap], { encoding: 'utf8' });

describe('W-M27 a capture copy a row names is never written again: a re-merge, failed, killed or committed, keeps its bytes (ASTRA :20719)', () => {
  // row: the emitter grew, the re-merge's row write fails (padded by another case). kill: killed right after it wrote the grown copy.
  // other: another case's row names the same copy; the emitter grows and this case is merged again and commits.
  // collide: another case names a copy under the name this re-merge would pick next (<emitter>.<case>-m<g>.jsonl); the re-merge commits.
  it.each([['grown capture, the row write fails', 'row'], ['grown capture, killed after the copy is written', 'kill'], ['another case names the copy, the re-merge commits', 'other'],
    ['another case names the next generation name, the re-merge commits', 'collide']])('W-M27 %s', async (_name, mode) => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    expect(merge(st, 'unpicked').stderr, 'first merge').toBe('');
    const before = merged(st, 'unpicked'), emitted = join(st.cap, readdirSync(st.cap).find(n => n.startsWith('murage-')));
    const rowFile = join(st.raw, `${TARGET}.json`), row = JSON.parse(readFileSync(rowFile, 'utf8'));
    let copy = row.trustV3.cases.unpicked.processes[0].capture, bytes = inPacket(st, copy);
    if (mode === 'collide') {
      copy = `${copy.slice(0, -'.jsonl'.length)}.unpicked-m2.jsonl`; bytes = Buffer.from('{"kind":"boot","note":"another case"}\n');
      writeFileSync(join(st.raw, TARGET, copy), bytes);
      row.trustV3.cases['picked-primary'] = { folder: row.trustV3.cases.unpicked.folder, processes: [{ ...row.trustV3.cases.unpicked.processes[0], capture: copy }] };
    }
    st.emitter.trustCaptureNotice('thread-9', 'turn-9', 'other turn');
    let run, blocks = 0;
    if (mode === 'row') {
      blocks = Math.ceil((Math.max(...Object.values(before).map(b => Buffer.from(b, 'base64').length)) + statSync(emitted).size + 1024) / 512);
      row.trustV3.cases['unknown-key'] = { folder: 'x'.repeat(blocks * 1024 + 4096), processes: [] };
    }
    if (mode === 'other') row.trustV3.cases['picked-primary'] = { folder: row.trustV3.cases.unpicked.folder, processes: [{ ...row.trustV3.cases.unpicked.processes[0] }] };
    writeFileSync(rowFile, `${JSON.stringify(row, null, 2)}\n`);
    run = mode === 'row' ? limitedMerge(st, 'unpicked', blocks) : mode === 'kill' ? captureKilledMerge(st, 'unpicked') : merge(st, 'unpicked');
    expect(statSync(emitted).size > bytes.length, 'the emitter grew after the first merge').toBe(true);
    const now2 = JSON.parse(readFileSync(rowFile, 'utf8')).trustV3.cases, holder = ['other', 'collide'].includes(mode) ? 'picked-primary' : 'unpicked';
    expect([['other', 'collide'].includes(mode) ? run.status === 0 : run.status !== 0 || run.signal === 'SIGKILL', now2[holder].processes[0].capture, existsSync(join(st.raw, TARGET, copy)) && inPacket(st, copy).equals(bytes)],
      `the copy the earlier row names keeps its name and bytes (${run.signal ?? run.stderr.trim()})`).toEqual([true, copy, true]);
    if (mode === 'kill') expect(merged(st, 'unpicked'), 'the killed merge left the earlier merge').toEqual(before);
    if (mode === 'kill') rmSync(join(st.raw, '.case-driver.lock'));
    // The next (or this) committed merge names the grown bytes and leaves no capture copy that no row names (the gate lists every file).
    if (!['other', 'collide'].includes(mode)) expect(merge(st, 'unpicked').stderr, 'the merge after commits').toBe('');
    const cases = JSON.parse(readFileSync(rowFile, 'utf8')).trustV3.cases, names = new Set(Object.values(cases).flatMap(c => c.processes.map(p => p.capture)));
    expect([inPacket(st, cases.unpicked.processes[0].capture).equals(readFileSync(emitted)), readdirSync(join(st.raw, TARGET)).filter(n => n.startsWith('murage-')).sort(), readdirSync(st.raw).filter(n => n.startsWith('.'))],
      'the committed re-merge names the grown bytes; every capture copy left is named; no temp left').toEqual([true, [...names].sort(), []]);
  });
});

describe('W-M28 a re-merge whose capture bytes did not change shares the copy another case names: the gate refuses two listed files with equal bytes (fuigo-bump.mjs:579)', () => {
  it('W-M28 unchanged emitter, another case names the copy, the re-merge commits', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    expect(merge(st, 'unpicked').stderr, 'first merge').toBe('');
    const rowFile = join(st.raw, `${TARGET}.json`), row = JSON.parse(readFileSync(rowFile, 'utf8'));
    row.trustV3.cases['picked-primary'] = { folder: row.trustV3.cases.unpicked.folder, processes: [{ ...row.trustV3.cases.unpicked.processes[0] }] };
    writeFileSync(rowFile, `${JSON.stringify(row, null, 2)}\n`);
    const run = merge(st, 'unpicked'), cases = JSON.parse(readFileSync(rowFile, 'utf8')).trustV3.cases;
    expect([run.stderr, cases.unpicked.processes[0].capture, readdirSync(join(st.raw, TARGET)).filter(n => n.startsWith('murage-')).length], 'both cases name one capture copy').toEqual(['', cases['picked-primary'].processes[0].capture, 1]);
  });
});

describe('W-M29 two capture names differing only in case are one file on Windows and macOS: the merge never picks a name another row names in any case (Astra r28 pass 3, r29 pass 1)', () => {
  // source: another case names murage-abc.jsonl and this case brings murage-Abc.jsonl. carried: another case names <emitter>.UNPICKED-m2.jsonl
  // (an earlier packet), this case is merged again and would pick <emitter>.unpicked-m2.jsonl. The Linux test disk keeps both, so the row is checked.
  it.each([['this case brings murage-Abc.jsonl, another case names murage-abc.jsonl', 'source'], ['another case names <emitter>.UNPICKED-m2.jsonl, this case is merged again', 'carried']])('W-M29 %s', async (_name, mode) => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    let emitted = join(st.cap, readdirSync(st.cap).find(n => n.startsWith('murage-'))), held = 'murage-abc.jsonl';
    if (mode === 'source') { renameSync(emitted, join(st.cap, 'murage-Abc.jsonl')); emitted = join(st.cap, 'murage-Abc.jsonl'); }
    else { expect(merge(st, 'unpicked').stderr, 'first merge').toBe(''); held = `${basename(emitted, '.jsonl')}.UNPICKED-m2.jsonl`; }
    const rowFile = join(st.raw, `${TARGET}.json`), row = JSON.parse(readFileSync(rowFile, 'utf8')), other = Buffer.from('{"kind":"boot","note":"another case"}\n');
    mkdirSync(join(st.raw, TARGET), { recursive: true }); writeFileSync(join(st.raw, TARGET, held), other);
    row.trustV3.cases['picked-primary'] = { folder: row.trustV3.cases.unpicked.folder, processes: [{ ...row.trustV3.cases.unpicked.processes[0], capture: held }] };
    writeFileSync(rowFile, `${JSON.stringify(row, null, 2)}\n`);
    if (mode === 'carried') st.emitter.trustCaptureNotice('thread-9', 'turn-9', 'other turn');
    const run = merge(st, 'unpicked'), cases = JSON.parse(readFileSync(rowFile, 'utf8')).trustV3.cases;
    const names = Object.values(cases).flatMap(c => c.processes.map(p => p.capture)).map(n => n.toLowerCase());
    expect([run.stderr.trim(), new Set(names).size === names.length, inPacket(st, held).equals(other), inPacket(st, cases.unpicked.processes[0].capture).equals(readFileSync(emitted))],
      'the merge commits; no two capture names the row lists are one file on a case-insensitive disk; both copies keep their bytes').toEqual(['', true, true, true]);
  });
});

describe('W-M30 a name another file in the packet folder holds is never picked: only ASCII names, compared in any case, against every file there (Astra r29 pass 2)', () => {
  // nfc: this case brings murage-caf\u00e9.jsonl, another case names murage-cafe\u0301.jsonl (one file on APFS). carried: another case names
  // murage-cafe\u0301.jsonl and this case brings its own emitter file. longs: APFS folds \u017f to s, JS toLowerCase does not. upper: the folder holds MURAGE-<emitter>.JSONL, which the capture filter skips.
  it.each([['this case brings an NFC name, another case names its NFD form', 'nfc'], ['another case names a non-ASCII capture copy', 'carried'],
    ['this case brings murage-\u017f.jsonl (long s), another case names murage-s.jsonl', 'longs'], ['the folder holds the emitter name in upper case', 'upper']])('W-M30 %s', async (_name, mode) => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    let emitted = join(st.cap, readdirSync(st.cap).find(n => n.startsWith('murage-')));
    const held = mode === 'upper' ? basename(emitted).toUpperCase() : mode === 'longs' ? 'murage-s.jsonl' : 'murage-cafe\u0301.jsonl', other = Buffer.from('{"kind":"boot","note":"another file"}\n');
    const brought = { nfc: 'murage-caf\u00e9.jsonl', longs: 'murage-\u017f.jsonl' }[mode];
    if (brought) { renameSync(emitted, join(st.cap, brought)); emitted = join(st.cap, brought); }
    const rowFile = join(st.raw, `${TARGET}.json`), row = JSON.parse(readFileSync(rowFile, 'utf8'));
    mkdirSync(join(st.raw, TARGET), { recursive: true }); writeFileSync(join(st.raw, TARGET, held), other);
    if (mode !== 'upper') row.trustV3.cases['picked-primary'] = { folder: row.trustV3.cases.unpicked.folder, processes: [{ ...row.trustV3.cases.unpicked.processes[0], capture: held }] };
    writeFileSync(rowFile, `${JSON.stringify(row, null, 2)}\n`);
    const run = merge(st, 'unpicked'), capture = JSON.parse(readFileSync(rowFile, 'utf8')).trustV3.cases.unpicked.processes[0].capture;
    expect([mode === 'upper' ? run.stderr.trim() === '' && capture.toLowerCase() !== held.toLowerCase() : run.status !== 0 && run.stderr.includes('is not an ASCII file name'), inPacket(st, held).equals(other)],
      `an NFC/NFD or non-ASCII name refuses the merge; an ASCII name is never one another file in the folder holds in any case (${run.stderr.trim()})`).toEqual([true, true]);
  });
});

describe('W-M31 every capture name a row lists is in the packet folder under that exact spelling: the checker opens it by that name (Astra r29 pass 3, r30 pass 1)', () => {
  // refuse: another case lists murage-abc.jsonl, the folder holds only murage-Abc.jsonl, so that row is already unreadable to the checker
  // (evidence-v3.mjs:130): the merge refuses before any write. both: a case-sensitive disk holds the listed murage-abc.jsonl and an
  // unnamed murage-Abc.jsonl; the merge commits and the sweep removes the unnamed one, so the folder lists every file.
  it.each([['another case lists murage-abc.jsonl, the folder holds only murage-Abc.jsonl', 'refuse'], ['the folder holds the listed murage-abc.jsonl and an unnamed murage-Abc.jsonl', 'both']].filter(([, mode]) => mode === 'refuse' || !FOLDS_CASE))('W-M31 %s', async (_name, mode) => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    const rowFile = join(st.raw, `${TARGET}.json`), row = JSON.parse(readFileSync(rowFile, 'utf8')), other = Buffer.from('{"kind":"boot","note":"another case"}\n');
    mkdirSync(join(st.raw, TARGET), { recursive: true }); writeFileSync(join(st.raw, TARGET, 'murage-Abc.jsonl'), other);
    if (mode === 'both') writeFileSync(join(st.raw, TARGET, 'murage-abc.jsonl'), other);
    row.trustV3.cases['picked-primary'] = { folder: row.trustV3.cases.unpicked.folder, processes: [{ ...row.trustV3.cases.unpicked.processes[0], capture: 'murage-abc.jsonl' }] };
    writeFileSync(rowFile, `${JSON.stringify(row, null, 2)}\n`);
    const listing = () => readdirSync(join(st.raw, TARGET)).sort().join('\n'), folderBefore = listing();
    const before = readFileSync(rowFile), run = merge(st, 'unpicked'), names = readdirSync(join(st.raw, TARGET)).filter(n => /^murage-.*\.jsonl$/.test(n));
    const keeps = n => existsSync(join(st.raw, TARGET, n)) && inPacket(st, n).equals(other);
    const listed = Object.values(JSON.parse(readFileSync(rowFile, 'utf8')).trustV3.cases).flatMap(c => c.processes.map(p => p.capture)).filter(Boolean);
    expect(mode === 'refuse'
      ? [run.status !== 0 && run.stderr.includes('picked-primary names murage-abc.jsonl: not in the packet folder under that exact name'), readFileSync(rowFile).equals(before) && listing() === folderBefore, keeps('murage-Abc.jsonl')]
      : [run.stderr.trim() === '', names.every(n => listed.includes(n)) && listed.every(n => names.includes(n)), keeps('murage-abc.jsonl')],
    `a row never lists a capture the folder holds only in another case; the folder holds exactly the listed copies (${run.stderr.trim()})`).toEqual([true, true, true]);
  });
});

describe('W-M32 the generation of a re-merge counts this case\'s files in any case: Windows and macOS hold unpicked-m1-p1.* as UNPICKED-m1-p1.* (Astra on trustcases 7775d2ba8f)', () => {
  it('W-M32 the folder holds the first merge as UNPICKED-m1-p1.*, this case is merged again', async () => {
    const st = await setup();
    spec(st, 'unpicked', [now()]); await tick();
    await session(st, 'sess-A', NEW, async () => { await tick(); processLine(st, 'sess-A', 'turn-1'); });
    expect(merge(st, 'unpicked').stderr, 'first merge').toBe('');
    const folder = join(st.raw, TARGET), first = readdirSync(folder).filter(n => n.startsWith('unpicked-m1-p1.'));
    for (const n of first) renameSync(join(folder, n), join(folder, `UNPICKED${n.slice('unpicked'.length)}`));
    const before = new Set(readdirSync(folder).map(n => n.toLowerCase())), run = merge(st, 'unpicked');
    const proc = packet(st, 'unpicked').processes[0], made = [proc.transcript, proc.observation].filter(n => typeof n === 'string');
    expect([run.stderr.trim(), first.length > 1 && made.length === 2 && made.every(n => !before.has(n.toLowerCase())), readdirSync(folder).filter(n => /^unpicked-m1-p1\./i.test(n))],
      'the re-merge takes a generation no file of this case holds in any case, and removes the earlier merge in every spelling').toEqual(['', true, []]);
  });
});

describe('W16 projectTrusted proof through the merge CLI', () => {
  const sid = 'sess-hooks';
  const rpc = (dir, msg) => ({ dir, msg });
  const hook = (id, value) => [
    rpc('in', { id, method: '_fuigo/hooks/list', params: { sessionId: sid } }),
    rpc('out', { id, result: { result: { projectTrusted: value } } }),
  ];
  const make = async (id, edit, approved = ['picked-primary', 'cloud-routed'].includes(id)) => {
    const st = await setup();
    spec(st, id, [now()]); await tick();
    await session(st, sid, NEW, async () => { await tick(); processLine(st, sid, 'turn-hooks'); });
    if (id === 'stop') st.emitter.trustCaptureStop('thread-1', 'turn-hooks');
    const path = join(st.cap, tapFile(st, '.jsonl')[0]);
    const existing = readFileSync(path, 'utf8').trimEnd().split('\n').map(JSON.parse);
    const frames = [
      ...hook('trust-tap-1', approved),
      rpc('in', { id: 2, method: 'session/prompt', params: { sessionId: sid } }),
      rpc('out', { id: 2, result: { stopReason: 'end_turn' } }),
      ...hook('trust-tap-2', approved),
    ];
    edit(frames, st);
    const t = existing.at(-1).t;
    writeFileSync(path, [...existing, ...frames.map(frame => ({ ...frame, t }))].map((frame, i) => line({ ...frame, seq: i + 1 })).join(''));
    return st;
  };
  const none = () => {};
  it.each([['picked-primary', true], ['unpicked', false]])('W16 %s writes the expected readings from the joined transcript', async (id, expected) => {
    const st = await make(id, none);
    const run = merge(st, id);
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(inPacket(st, packet(st, id).processes[0].observation)).projectTrusted).toEqual({ before: expected, after: expected });
  });
  it('W16 confirmed Stop with an unanswered prompt requires only BEFORE', async () => {
    const st = await make('stop', frames => frames.splice(3));
    const run = merge(st, 'stop');
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(inPacket(st, packet(st, 'stop').processes[0].observation)).projectTrusted).toEqual({ before: false });
  });
  it('W16 routed observation omits a previous model input reference', async () => {
    const st = await make('cloud-routed', none);
    const path = join(st.raw, `${TARGET}.json`);
    const row = JSON.parse(readFileSync(path, 'utf8'));
    row.trustV3.cases['cloud-routed'].processes[0].modelInputs = 'previous-model-input.json';
    writeFileSync(path, line(row));
    const run = merge(st, 'cloud-routed');
    expect(run.status, run.stderr).toBe(0);
    expect(packet(st, 'cloud-routed').processes[0].modelInputs).toBeUndefined();
  });
  it.each([
    ['wrong before', frames => { frames[1].msg.result.result.projectTrusted = false; }],
    ['wrong after', frames => { frames[5].msg.result.result.projectTrusted = false; }],
    ['missing before', frames => frames.splice(0, 2)],
    ['missing after', frames => frames.splice(4, 2)],
    ['one level up', frames => { frames[1].msg.result = { projectTrusted: true }; }],
    ['both levels', frames => { frames[1].msg.result.projectTrusted = true; }],
    ['string', frames => { frames[1].msg.result.result.projectTrusted = 'true'; }],
    ['number', frames => { frames[1].msg.result.result.projectTrusted = 1; }],
    ['null', frames => { frames[1].msg.result.result.projectTrusted = null; }],
    ['field absent', frames => { delete frames[1].msg.result.result.projectTrusted; }],
    ['nested result is not an object', frames => { frames[1].msg.result.result = true; }],
    ['error reply', frames => { frames[1].msg.error = { code: -32601 }; }],
    ['unanswered reading', frames => frames.splice(1, 1)],
    ['reversed direction', frames => { frames[1].dir = 'in'; }],
    ['reused pair id', frames => { frames[4].msg.id = frames[5].msg.id = frames[0].msg.id; }],
    ['fully reversed pair', frames => { frames[0].dir = 'out'; frames[1].dir = 'in'; }],
    ['one pair reused for two prompts', frames => frames.push(rpc('in', { id: 3, method: 'session/prompt', params: { sessionId: sid } }), rpc('out', { id: 3, result: { stopReason: 'end_turn' } }), ...hook('trust-tap-3', true))],
    ['duplicate before', frames => frames.splice(2, 0, ...hook('trust-tap-3', true))],
    ['duplicate after', frames => frames.push(...hook('trust-tap-3', true))],
    ['different transcript', (frames, st) => writeFileSync(join(st.cap, 'proc-other.jsonl'), frames.splice(4, 2).map(line).join(''))],
    ['wrong session', frames => { frames[0].msg.params.sessionId = 'different-session'; }],
    ['later trust reply', frames => frames.splice(2, 0, rpc('in', { id: 'trust-1', result: { outcome: 'reject' } }))],
    ['after request too early', frames => frames.splice(3, 0, ...frames.splice(4, 2))],
    ['second prompt without readings', frames => frames.push(rpc('in', { id: 3, method: 'session/prompt', params: { sessionId: sid } }), rpc('out', { id: 3, result: { stopReason: 'end_turn' } }))],
  ])('W16 rejects %s before publishing the case', async (label, edit) => {
    const st = await make('picked-primary', edit);
    const row = join(st.raw, `${TARGET}.json`), original = readFileSync(row);
    const run = merge(st, 'picked-primary');
    expect([run.status, /projectTrusted/.test(run.stderr), readFileSync(row).equals(original), existsSync(join(st.raw, TARGET))], label).toEqual([1, true, true, false]);
  });
  it('W16 rejects intervening inbound RPC before AFTER', async () => {
    const st = await make('picked-primary', frames => frames.splice(4, 0, rpc('in', { method: 'session/cancel', params: { sessionId: sid } })));
    const path = join(st.raw, `${TARGET}.json`), original = readFileSync(path);
    const run = merge(st, 'picked-primary');
    expect([run.status, /projectTrusted/.test(run.stderr), readFileSync(path).equals(original)]).toEqual([1, true, true]);
  });
});
