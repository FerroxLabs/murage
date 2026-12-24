import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempDirSync } from '../server/testing/cleanup.ts';
import { writeTapShim } from './fuigo-trust-capture.mjs';

const TAP = fileURLToPath(new URL('./fuigo-trust-tap.mjs', import.meta.url));
const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) removeTempDirSync(dir); });

// A stand-in agent on the far side of the tap: answers session/new with its pid, asks folder trust, then answers the prompt.
const AGENT = `#!/usr/bin/env node
if (process.argv.includes('--version')) { process.stdout.write('fuigo 1.0.48\\n'); process.exit(0); }
let held = '';
const send = msg => process.stdout.write(JSON.stringify(msg) + '\\n');
process.stdin.on('data', chunk => {
  held += chunk;
  for (let at = held.indexOf('\\n'); at >= 0; at = held.indexOf('\\n')) {
    const line = held.slice(0, at); held = held.slice(at + 1);
    let msg; try { msg = JSON.parse(line); } catch { process.stdout.write('agent-saw-non-json\\n'); continue; }
    if (msg.method === 'session/new') { send({ id: msg.id, result: { sessionId: 's1', _meta: { pid: process.pid } } }); send({ id: 'trust-1', method: '_fuigo/folder_trust/request', params: { workspace: msg.params.cwd, scope: 'configAndCommands' } }); }
    else if (msg.method === 'session/new-then-close-stdin') { send({ id: 'trust-1', method: '_fuigo/folder_trust/request', params: { workspace: msg.params.cwd, scope: 'configAndCommands' } }); process.stdin.destroy(); import('node:fs').then(fs => { try { fs.closeSync(0); } catch {} }); setTimeout(() => process.exit(0), 400); }
    else if (msg.method === 'session/prompt') { send({ method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', status: 'completed' } } }); send({ id: msg.id, result: { stopReason: 'end_turn' } }); }
  }
});
process.stdin.on('end', () => process.exit(0));
`;

const setup = () => {
  const dir = mkdtempSync(join(tmpdir(), 'trust-tap-')); dirs.push(dir);
  // An absolute interpreter, as a native fuigo needs no PATH (the version probe runs with a stripped env).
  const real = join(dir, 'agent.mjs'); writeFileSync(real, AGENT.replace('#!/usr/bin/env node', `#!${process.execPath}`)); chmodSync(real, 0o755);
  return { dir, real };
};
/** Plays Murage: writes each chunk after the agent output so far contains `waitFor` (and `pauseMs` later, so pipe
 * writes stay separate chunks), collects every stdout byte. */
const drive = ({ dir, real }, steps) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [TAP, 'agent', 'stdio'], { env: { ...process.env, MURAGE_TRUST_TAP_REAL: real, MURAGE_TRUST_TAP_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', err = '', step = 0, paused = false;
  const next = () => {
    while (!paused && step < steps.length && out.includes(steps[step].waitFor ?? '')) {
      if (steps[step].pauseMs) { paused = true; setTimeout(() => { paused = false; child.stdin.write(steps[step++].write); next(); }, steps[step].pauseMs); return; }
      child.stdin.write(steps[step++].write);
    }
    if (!paused && step === steps.length) child.stdin.end();
  };
  child.stdout.on('data', chunk => { out += chunk; next(); });
  child.stderr.on('data', chunk => { err += chunk; });
  child.on('error', reject);
  child.on('close', code => resolve({ code, out, err }));
  next();
});
const captures = dir => readdirSync(dir).filter(name => name.startsWith('proc-')).sort();
const line = msg => `${JSON.stringify(msg)}\n`;
const NEW = { id: 1, method: 'session/new', params: { cwd: '/fixture/workspace' } };
const REPLY = { id: 'trust-1', result: { outcome: 'trust', scope: 'configAndCommands', duration: 'process' } };
const PROMPT = { id: 2, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'fixture command' }] } };

describe('W-TAP1 the tap records the real stdio RPC in checker order and forwards every byte', () => {
  it('ordered raw records, exact passthrough, process identity and the reply write time', async () => {
    const s = setup();
    const run = await drive(s, [{ write: line(NEW) }, { waitFor: 'trust-1', write: line(REPLY) }, { write: line(PROMPT) }, { waitFor: 'end_turn', write: '' }]);
    expect(run.code, run.err).toBe(0);
    const [transcriptFile, observationFile] = captures(s.dir);
    const records = readFileSync(join(s.dir, transcriptFile), 'utf8').split('\n').filter(Boolean).map(text => JSON.parse(text));
    expect(records.map(r => [r.seq, r.dir, r.msg.method ?? `reply:${r.msg.id ?? ''}`])).toEqual([
      [1, 'in', 'session/new'], [2, 'out', 'reply:1'], [3, 'out', '_fuigo/folder_trust/request'], [4, 'in', 'reply:trust-1'],
      [5, 'in', 'session/prompt'], [6, 'out', 'session/update'], [7, 'out', 'reply:2']]);
    expect(records.every((r, n) => n === 0 || Date.parse(r.t) >= Date.parse(records[n - 1].t)), 'RPC clock never moves backwards').toBe(true);
    expect(records[0].msg).toEqual(NEW); expect(records[3].msg).toEqual(REPLY); expect(records[4].msg).toEqual(PROMPT);
    expect(run.out, 'Murage receives exactly the agent bytes').toBe(records.filter(r => r.dir === 'out').map(r => line(r.msg)).join(''));
    const observed = JSON.parse(readFileSync(join(s.dir, observationFile), 'utf8'));
    expect(observed).toMatchObject({ source: 'capture-driver', pid: records[1].msg.result._meta.pid, cwd: '/fixture/workspace', exitCode: 0, faults: [],
      binarySha256: createHash('sha256').update(readFileSync(s.real)).digest('hex') });
    expect(observed.argv.includes('--trust'), 'no automatic launch grant').toBe(false);
    expect(Date.parse(observed.replyWrittenAt) >= Date.parse(records[3].t) && Date.parse(observed.replyWrittenAt) <= Date.parse(records[4].t),
      'replyWrittenAt is the trust reply write callback, before the prompt').toBe(true);
    expect(Date.parse(observed.createdAt) <= Date.parse(records[0].t) && Date.parse(observed.exitedAt) >= Date.parse(records.at(-1).t), 'capture inside the process lifetime').toBe(true);
  });
});

describe('W-TAP2 framing: split chunks and non-JSON lines', () => {
  it('a message split across writes is one record; a non-JSON line is a fault, still forwarded', async () => {
    const s = setup(), text = line(NEW);
    const run = await drive(s, [{ write: text.slice(0, 20) }, { pauseMs: 150, write: text.slice(20) }, { pauseMs: 150, write: 'not json\n' }, { waitFor: 'agent-saw-non-json', write: '' }]);
    expect(run.code, run.err).toBe(0);
    const [transcriptFile, observationFile] = captures(s.dir);
    const records = readFileSync(join(s.dir, transcriptFile), 'utf8').split('\n').filter(Boolean).map(t => JSON.parse(t));
    expect(records.filter(r => r.dir === 'in').map(r => r.msg), 'split message recorded once and whole').toEqual([NEW]);
    expect(run.out.includes('agent-saw-non-json'), 'non-JSON bytes still reach the agent').toBe(true);
    expect(JSON.parse(readFileSync(join(s.dir, observationFile), 'utf8')).faults.map(f => [f.dir, f.error]), 'non-JSON lines are faults').toEqual([['in', 'non-JSON line'], ['out', 'non-JSON line']]);
  });
});

describe('W-TAP3 every agent process gets its own capture', () => {
  it('two invocations never overwrite each other', async () => {
    const s = setup();
    await drive(s, [{ write: line(NEW) }, { waitFor: 'trust-1', write: '' }]);
    await drive(s, [{ write: line(NEW) }, { waitFor: 'trust-1', write: '' }]);
    expect(captures(s.dir).length, 'two transcript + observation pairs').toBe(4);
  });
});

describe('W-TAP4 the PATH shim works under the stripped version-probe environment', () => {
  it('fuigo --version answers through the tap with an empty env, and a session through the shim is captured', async () => {
    const s = setup(), shim = writeTapShim({ real: s.real, dir: join(s.dir, 'cap'), shimDir: join(s.dir, 'bin') });
    const probe = spawnSync(shim, ['--version'], { env: {}, encoding: 'utf8' });
    expect(probe.stdout, probe.stderr).toBe('fuigo 1.0.48\n');
    const child = spawn(shim, ['agent', 'stdio'], { env: {}, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; if (out.includes('trust-1')) child.stdin.end(); });
    child.stdin.write(line(NEW));
    await new Promise(done => child.on('close', done));
    const transcripts = readdirSync(join(s.dir, 'cap')).filter(name => name.endsWith('.jsonl')).map(name => readFileSync(join(s.dir, 'cap', name), 'utf8')).filter(Boolean);
    expect(transcripts.map(text => text.split('\n').filter(Boolean).map(t => JSON.parse(t).msg.method ?? 'reply')), 'the session went through the tap').toEqual([['session/new', 'reply', '_fuigo/folder_trust/request']]);
  });
});

describe('W-TAP5 an agent that stops reading cannot crash the tap or fake a delivered reply', () => {
  it('EPIPE on the trust reply is a fault, no replyWrittenAt, and the observation is still written', async () => {
    const s = setup();
    const run = await drive(s, [{ write: line({ ...NEW, method: 'session/new-then-close-stdin' }) }, { waitFor: 'trust-1', pauseMs: 150, write: line(REPLY) }]);
    expect(run.code, run.err).toBe(0);
    const [, observationFile] = captures(s.dir);
    const observed = JSON.parse(readFileSync(join(s.dir, observationFile), 'utf8'));
    expect([observed.replyWrittenAt, observed.faults.map(f => [f.dir, f.error])], 'failed reply write is a fault, never delivered').toEqual([undefined, [['in', 'EPIPE']]]);
  });
});

describe('W-TAP6 a hangup reaches the agent through the tap', () => {
  it('SIGHUP to the tap is forwarded: the agent ends on SIGHUP and the observation is still written', async () => {
    const s = setup();
    const child = spawn(process.execPath, [TAP, 'agent', 'stdio'], { env: { ...process.env, MURAGE_TRUST_TAP_REAL: s.real, MURAGE_TRUST_TAP_DIR: s.dir }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; if (out.includes('trust-1')) child.kill('SIGHUP'); });
    child.stdin.write(line(NEW));
    const [code, signal] = await new Promise(done => child.on('close', (c, sig) => done([c, sig])));
    const observationFile = captures(s.dir).find(name => name.endsWith('.observation.json'));
    const observed = observationFile ? JSON.parse(readFileSync(join(s.dir, observationFile), 'utf8')) : {};
    expect([signal, observed.exitSignal], 'tap survives to record the agent ending on the forwarded SIGHUP').toEqual([null, 'SIGHUP']);
    expect(code).toBe(1);
  });
});

describe('W-TAP7 a killed tap still leaves its start facts (TRUST-DESIGN-1024 B4)', () => {
  it('SIGKILL mid-session: the observation already holds source, pid, createdAt, argv and binary digest, and no exitedAt', async () => {
    const s = setup();
    const child = spawn(process.execPath, [TAP, 'agent', 'stdio'], { env: { ...process.env, MURAGE_TRUST_TAP_REAL: s.real, MURAGE_TRUST_TAP_DIR: s.dir }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; if (out.includes('trust-1')) child.kill('SIGKILL'); });
    child.stdin.write(line(NEW));
    const signal = await new Promise(done => child.on('close', (c, sig) => done(sig)));
    const agentPid = JSON.parse(out.split('\n')[0]).result._meta.pid;
    try { process.kill(agentPid, 'SIGKILL'); } catch { /* the agent already ended on stdin EOF */ }
    expect(signal, 'the tap itself was killed, so close never ran').toBe('SIGKILL');
    const observations = captures(s.dir).filter(name => name.endsWith('.observation.json'));
    expect(observations, 'a killed tap leaves its observation').toHaveLength(1);
    const observed = JSON.parse(readFileSync(join(s.dir, observations[0]), 'utf8'));
    const binarySha256 = createHash('sha256').update(readFileSync(s.real)).digest('hex');
    expect([observed.source, observed.pid, Number.isFinite(Date.parse(observed.createdAt)), observed.argv, observed.binarySha256, observed.exitedAt], 'start facts, still open').toEqual(['capture-driver', agentPid, true, [s.real, 'agent', 'stdio'], binarySha256, undefined]);
    const first = JSON.parse(readFileSync(join(s.dir, observations[0].replace('.observation.json', '.jsonl')), 'utf8').split('\n')[0]);
    expect(Date.parse(observed.createdAt) <= Date.parse(first.t), 'createdAt is taken before the first forwarded record (design s4)').toBe(true);
  });
});

// Store snapshots (TRUST-DESIGN-1024 s4) through the real shim as Murage spawns it: murage and own come from fuigo.tap.json beside
// the shim, seed from the FUIGO_HOME the child inherits.
const storeSetup = () => {
  const s = setup(), cap = join(s.dir, 'cap'), dataDir = join(s.dir, 'data'), ownerHome = join(s.dir, 'owner'), seedHome = join(s.dir, 'seed');
  for (const d of [dataDir, ownerHome, seedHome]) mkdirSync(d);
  writeFileSync(join(dataDir, 'folder-trust.json'), '{"folders":{"A":1}}');
  writeFileSync(join(ownerHome, 'trusted_folders.toml'), 'own = 1\n');
  const shim = writeTapShim({ real: s.real, dir: cap, shimDir: join(s.dir, 'bin'), dataDir, ownerHome });
  return { ...s, cap, dataDir, seedHome, shim };
};
/** Spawns the shim; `onTrust` runs once the agent asked folder trust, with the child. Resolves with the exit signal. */
const viaShim = (st, onTrust) => new Promise(resolve => {
  const child = spawn(st.shim, ['agent', 'stdio'], { env: { FUIGO_HOME: st.seedHome }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '', fired = false;
  child.stdout.on('data', chunk => { out += chunk; if (!fired && out.includes('trust-1')) { fired = true; onTrust(child, out); } });
  child.on('close', (code, signal) => resolve({ signal, out }));
  child.stdin.write(line(NEW));
});
const procFiles = (st, suffix) => readdirSync(st.cap).filter(name => name.endsWith(suffix)).sort((a, b) => parseInt(a.split('-')[2], 10) - parseInt(b.split('-')[2], 10));
const readCap = (st, name) => readFileSync(join(st.cap, name));
const records = (st, observationName) => readCap(st, observationName.replace('.observation.json', '.jsonl')).toString().split('\n').filter(Boolean).map(t => JSON.parse(t));

describe('W-TAP8 the tap copies each store before spawn and again at close (TRUST-DESIGN-1024 s4)', () => {
  it('before is the pre-spawn bytes, after is the close bytes, a missing store is zero bytes absent, bound to the process', async () => {
    const st = storeSetup();
    await viaShim(st, child => { writeFileSync(join(st.dataDir, 'folder-trust.json'), '{"folders":{"B":2}}'); child.stdin.end(); });
    const manifests = procFiles(st, '.stores.json');
    expect(manifests, 'one store manifest per process').toHaveLength(1);
    const m = JSON.parse(readCap(st, manifests[0]).toString());
    expect(readCap(st, m.murage.before).toString(), 'murage before = bytes before spawn').toBe('{"folders":{"A":1}}');
    expect(readCap(st, m.murage.after).toString(), 'murage after = bytes at close, not a second copy of before').toBe('{"folders":{"B":2}}');
    expect([readCap(st, m.own.before).toString(), readCap(st, m.own.after).toString()], 'own store both sides').toEqual(['own = 1\n', 'own = 1\n']);
    expect([m.seed.beforeAbsent, readCap(st, m.seed.before).length, m.seed.afterAbsent, readCap(st, m.seed.after).length], 'missing seed store = zero bytes, absent').toEqual([true, 0, true, 0]);
    const observed = JSON.parse(readCap(st, procFiles(st, '.observation.json')[0]).toString()), recs = records(st, procFiles(st, '.observation.json')[0]);
    expect(['murage', 'own', 'seed'].map(k => [m[k].home, m[k].processId]), 'bound to this process and its FUIGO home').toEqual(Array(3).fill([st.seedHome, `${observed.pid}:${observed.createdAt}`]));
    expect(['murage', 'own', 'seed'].every(k => Date.parse(m[k].beforeAt) <= Date.parse(observed.createdAt) && Date.parse(m[k].afterAt) >= Date.parse(recs.at(-1).t)), 'before precedes the process, after follows its last record').toBe(true);
  });
});

describe('W-TAP9 ORPHAN-AFTER: the next tap start fills a killed tap\'s missing after (TRUST-DESIGN-1024 s4)', () => {
  it('SIGKILLed tap, store changed, next process: the dead one gets after = the current bytes, taken before the next process', async () => {
    const st = storeSetup();
    const killed = await viaShim(st, child => child.kill('SIGKILL'));
    const agentPid = JSON.parse(killed.out.split('\n')[0]).result._meta.pid;
    try { process.kill(agentPid, 'SIGKILL'); } catch { /* agent already ended */ }
    await new Promise(done => { const gone = () => { try { process.kill(agentPid, 0); setTimeout(gone, 20); } catch { done(); } }; gone(); });
    expect(killed.signal, 'the tap was killed before close').toBe('SIGKILL');
    writeFileSync(join(st.dataDir, 'folder-trust.json'), '{"folders":{"C":3}}');
    await viaShim(st, child => child.stdin.end());
    const manifests = procFiles(st, '.stores.json'), [deadObs, nextObs] = procFiles(st, '.observation.json');
    expect(manifests, 'both processes left a store manifest').toHaveLength(2);
    const m = JSON.parse(readCap(st, manifests[0]).toString());
    expect(m.murage.after, 'the killed process has an after').toBeTypeOf('string');
    expect(readCap(st, m.murage.after).toString(), 'after = the bytes at the next start').toBe('{"folders":{"C":3}}');
    const next = JSON.parse(readCap(st, nextObs).toString()), recs = records(st, deadObs);
    expect(['murage', 'own', 'seed'].every(k => Date.parse(m[k].afterAt) >= Date.parse(recs.at(-1).t) && Date.parse(m[k].afterAt) <= Date.parse(next.createdAt)), 'after lies between the dead process\'s last record and the next process').toBe(true);
  });
});

describe('W-TAP10 ORPHAN-AFTER leaves a running process to its own close and skips an unreadable manifest', () => {
  it('a second tap starting while the first runs neither fills the first nor fails on a half-written manifest', async () => {
    const st = storeSetup();
    let firstChild;
    const first = viaShim(st, child => { firstChild = child; });
    await new Promise(done => { const wait = () => (firstChild ? done() : setTimeout(wait, 20)); wait(); });
    writeFileSync(join(st.cap, 'proc-1-1.stores.json'), '{"murage":');
    writeFileSync(join(st.dataDir, 'folder-trust.json'), '{"folders":{"X":4}}');
    const second = await viaShim(st, child => child.stdin.end());
    expect(second.out.includes('trust-1'), 'the second session went through despite the half-written manifest').toBe(true);
    const firstName = procFiles(st, '.stores.json').filter(name => name !== 'proc-1-1.stores.json')[0];
    expect(firstName, 'the first process left its store manifest').toBeTypeOf('string');
    expect(JSON.parse(readCap(st, firstName).toString()).murage.after, 'the running first process got no orphan after').toBeUndefined();
    writeFileSync(join(st.dataDir, 'folder-trust.json'), '{"folders":{"Y":5}}');
    firstChild.stdin.end(); await first;
    const m = JSON.parse(readCap(st, firstName).toString());
    expect(readCap(st, m.murage.after).toString(), 'its own close took the after').toBe('{"folders":{"Y":5}}');
  });
});
