#!/usr/bin/env node
// Producer: MAIN capture hosts; tap code owner q1025-trustemit (q1024-trustcapture retired, MAIN-RULING :14850). Consumer: scripts/fuigo-trust-capture.mjs -> fuigo-trust-evidence-v3 captureView.
// The ACP stdio tap: Murage spawns this in place of fuigo (a PATH shim), it spawns the real binary and forwards every byte
// unchanged, and records each newline-delimited JSON-RPC message as { seq, t, dir, msg } (dir "in" = Murage -> Fuigo).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const TRUST_METHODS = new Set(['fuigo/folder_trust/request', '_fuigo/folder_trust/request']);

/** Splits a byte stream into lines; complete lines only, the rest is held for the next chunk. */
const lineSplitter = onLine => {
  let held = Buffer.alloc(0);
  return {
    push(chunk) {
      held = Buffer.concat([held, chunk]);
      for (let at = held.indexOf(10); at >= 0; at = held.indexOf(10)) { onLine(held.subarray(0, at)); held = held.subarray(at + 1); }
    },
    rest: () => held,
  };
};

const writeObservation = (file, observed) => writeFileSync(file, `${JSON.stringify(observed, null, 2)}\n`);

// Store snapshots (TRUST-DESIGN-1024 s4): murage = <data dir>/folder-trust.json, own = <owner Fuigo home>/trusted_folders.toml,
// seed = this process's FUIGO home (the env the child inherits). One manifest per process, `<base>.stores.json`, shaped as the
// checker reads process.stores (evidence-v3.mjs:192-200); each side is a byte copy beside the transcript.
const STORE_KINDS = ['murage', 'own', 'seed'];
const STORES_SUFFIX = '.stores.json';
/** Copies one store to `<base>.<kind>.<side>`; a missing store is zero bytes with absent: true. */
const copyStore = (from, base, kind, side) => {
  let bytes, absent = false;
  try { bytes = readFileSync(from); } catch (error) { if (error.code !== 'ENOENT') throw error; bytes = Buffer.alloc(0); absent = true; }
  const file = `${base}.${kind}.${side}`;
  writeFileSync(file, bytes);
  return { [side]: basename(file), [`${side}Absent`]: absent };
};
const writeAfter = (manifestFile, manifest, at) => {
  const base = manifestFile.slice(0, -STORES_SUFFIX.length);
  for (const kind of STORE_KINDS) Object.assign(manifest[kind], copyStore(manifest[kind].path, base, kind, 'after'), { afterAt: at });
  writeObservation(manifestFile, manifest);
};

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
/** ORPHAN-AFTER (TRUST-DESIGN-1024 s4): fills the missing `after` of every earlier process in `dir` that has start facts
 * (processId), no `after` and is no longer running, as a tap killed before close leaves it. A running process is left to its own
 * close; a manifest that cannot be read (another tap mid-write) is skipped and keeps no `after`, so the checker refuses it. */
export function closeOrphanStores(dir, now = () => new Date()) {
  for (const name of readdirSync(dir).filter(entry => entry.startsWith('proc-') && entry.endsWith(STORES_SUFFIX))) {
    const file = join(dir, name);
    let manifest;
    try { manifest = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    if (!STORE_KINDS.every(kind => manifest[kind]?.processId) || STORE_KINDS.every(kind => manifest[kind].after !== undefined)) continue;
    if (!alive(Number(manifest.murage.processId.split(':')[0]))) writeAfter(file, manifest, now().toISOString());
  }
}

/** Runs the real binary behind the tap. Resolves with the observation once the child has exited and every record is on disk. */
export function runTap({ real, args = [], transcript, observation, stores, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, now = () => new Date() }) {
  if (!real || !transcript || !observation) throw new Error('fuigo-trust-tap: real binary, transcript and observation paths are required');
  writeFileSync(transcript, '');
  // Stores BEFORE spawn: earlier orphans first, then this process's own `before` (stores = { dataDir, ownerHome, home }).
  let manifest, manifestFile;
  if (stores) {
    if (![stores.dataDir, stores.ownerHome, stores.home].every(path => typeof path === 'string' && path)) throw new Error('fuigo-trust-tap: stores need dataDir, ownerHome and home');
    closeOrphanStores(dirname(transcript), now);
    const base = transcript.replace(/\.jsonl$/, ''), beforeAt = now().toISOString();
    const paths = { murage: join(stores.dataDir, 'folder-trust.json'), own: join(stores.ownerHome, 'trusted_folders.toml'), seed: join(stores.home, 'trusted_folders.toml') };
    manifestFile = `${base}${STORES_SUFFIX}`;
    manifest = Object.fromEntries(STORE_KINDS.map(kind => [kind, { path: paths[kind], home: stores.home, beforeAt, ...copyStore(paths[kind], base, kind, 'before') }]));
  }
  const binarySha256 = createHash('sha256').update(readFileSync(real)).digest('hex');
  const observed = { source: 'capture-driver', argv: [real, ...args], binarySha256, faults: [] };
  const trustAsks = new Set();
  let seq = 0;
  const record = (dir, line) => {
    const text = line.toString('utf8');
    if (!text.trim()) return null;
    let msg;
    try { msg = JSON.parse(text); } catch { observed.faults.push({ dir, at: now().toISOString(), error: 'non-JSON line', bytes: text.length }); return null; }
    const entry = { seq: ++seq, t: now().toISOString(), dir, msg };
    appendFileSync(transcript, `${JSON.stringify(entry)}\n`);
    if (dir === 'out' && msg && TRUST_METHODS.has(msg.method)) trustAsks.add(msg.id);
    if (dir === 'in' && msg && msg.method === undefined && trustAsks.has(msg.id)) return 'trust-reply';
    if (dir === 'in' && msg && ['session/new', 'session/load'].includes(msg.method) && observed.cwd === undefined) observed.cwd = msg.params?.cwd;
    return null;
  };
  return new Promise((resolve, reject) => {
    const child = spawn(real, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    observed.pid = child.pid;
    // An agent that stops reading (EPIPE) or a Murage that stops reading must not crash the tap before the observation is written.
    child.stdin.on('error', error => observed.faults.push({ dir: 'in', at: now().toISOString(), error: error.code ?? error.message }));
    stdout.on?.('error', error => observed.faults.push({ dir: 'out', at: now().toISOString(), error: error.code ?? error.message }));
    observed.createdAt = now().toISOString();
    // Start facts first (TRUST-DESIGN-1024 B4): a tap killed before close (Stop, Windows Job) still leaves the process identity.
    // It has no exitedAt, so the checker refuses it until close rewrites it (evidence-v3.mjs:153).
    writeObservation(observation, observed);
    if (manifest) { for (const kind of STORE_KINDS) manifest[kind].processId = `${observed.pid}:${observed.createdAt}`; writeObservation(manifestFile, manifest); }
    const fromAgent = lineSplitter(line => record('out', line));
    child.stdout.on('data', chunk => { fromAgent.push(chunk); stdout.write(chunk); });
    child.stderr.on('data', chunk => stderr.write(chunk));
    // A reply's write callback is the moment the agent can read it: replyWrittenAt is taken there, never at receipt.
    // Inbound lines are handled one at a time, and the line after a trust reply waits for that reply's write callback, so
    // every later inbound record (the first prompt included) is stamped after replyWrittenAt.
    let inbound = Promise.resolve();
    const forward = (line, ending) => new Promise(done => {
      // A failed write is a fault, never a delivered reply.
      if (record('in', line) === 'trust-reply') child.stdin.write(Buffer.concat([line, ending]), error => { if (!error) observed.replyWrittenAt ??= now().toISOString(); done(); });
      else { child.stdin.write(Buffer.concat([line, ending])); done(); }
    });
    const toAgent = lineSplitter(line => { inbound = inbound.then(() => forward(line, Buffer.from('\n'))); });
    const onInput = chunk => toAgent.push(chunk);
    stdin.on('data', onInput);
    stdin.on('end', () => { inbound = inbound.then(async () => { const rest = toAgent.rest(); if (rest.length) await forward(rest, Buffer.alloc(0)); child.stdin.end(); }); });
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.once(signal, () => child.kill(signal));
    child.on('error', reject);
    child.on('close', (code, signal) => {
      stdin.off('data', onInput);
      const rest = fromAgent.rest(); if (rest.length) record('out', rest);
      Object.assign(observed, { exitedAt: now().toISOString(), exitCode: code, exitSignal: signal });
      // Stores AFTER at close, always rewritten (an orphan fill taken while this process was still live is replaced).
      if (manifest) writeAfter(manifestFile, manifest, observed.exitedAt);
      writeObservation(observation, observed);
      resolve(observed);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // One file pair per agent process (version probes included), so no invocation ever overwrites another's capture.
  // MURAGE_TRUST_TAP_CONFIG (fuigo.tap.json beside the shim, set in the shim itself, never by Murage) names the store locations.
  const { MURAGE_TRUST_TAP_REAL: real, MURAGE_TRUST_TAP_DIR: dir, MURAGE_TRUST_TAP_CONFIG: configFile } = process.env;
  const base = dir && join(dir, `proc-${process.pid}-${Date.now()}`);
  const config = configFile ? JSON.parse(readFileSync(configFile, 'utf8')) : undefined;
  const stores = config && { dataDir: config.dataDir, ownerHome: config.ownerHome, home: process.env.FUIGO_HOME || join(homedir(), '.fuigo') };
  runTap({ real, args: process.argv.slice(2), transcript: base && `${base}.jsonl`, observation: base && `${base}.observation.json`, stores })
    .then(observed => { process.exitCode = observed.exitCode ?? 1; stdinRelease(); })
    .catch(error => { console.error(error.message); process.exitCode = 1; stdinRelease(); });
}
function stdinRelease() { process.stdin.pause(); process.stdin.unref?.(); }
