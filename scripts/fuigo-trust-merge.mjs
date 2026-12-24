// Producer: q1025-trustemit (assembler merge, TRUST-DESIGN-1024 s3 JOIN + s4). Inputs: the tap's proc-* files (fuigo-trust-tap.mjs)
// and the emitter's murage-*.jsonl (server/decision/trust-capture.ts) in one capture dir, and the case spec q1025-trustcases'
// driver wrote into <raw>/<target>.json. Consumer: fuigo-trust-evidence-v3 checkCase, through status/assemble. Checker = MAIN.
// Fills each process of one case with its transcript, observation, authority, capture and stores, or refuses the whole case.
// Model input (recorder, s4) is not built yet: no modelInputs is written, so the checker still refuses every case.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TRUST_V3_CASES } from './fuigo-trust-evidence-v3.mjs';
import { TRUST_CASE_RUNBOOK } from './fuigo-trust-cases.mjs';
import { FUIGO_TARGET_OSES } from './prepare-fuigo.mjs';

const fail = detail => { throw new Error(`trust-merge: ${detail}`); };
const time = value => typeof value === 'string' ? Date.parse(value) : NaN;
const jsonLines = (source, file, what) => {
  try { return source(file).toString('utf8').split('\n').filter(line => line.trim()).map(line => JSON.parse(line)); }
  catch (error) { return fail(`${what} is unreadable: ${error.message}`); }
};
const KINDS = ['murage', 'own', 'seed'];
const CAPTURE = /^murage-.*\.jsonl$/;

/** One tap process: its files and every session/new or session/load the engine answered, as { sessionId, t } on the tap's clock
 * (session/new -> result.sessionId, session/load -> params.sessionId, as the emitter keys its process line). */
function readTap(source, dir, name) {
  const base = name.slice(0, -'.observation.json'.length);
  let observed;
  try { observed = JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch (error) { fail(`${name} is unreadable: ${error.message}`); }
  const records = existsSync(join(dir, `${base}.jsonl`)) ? jsonLines(source, join(dir, `${base}.jsonl`), `${base}.jsonl`) : [];
  const answers = [], asked = records.filter(r => r.dir === 'in' && ['session/new', 'session/load'].includes(r.msg?.method));
  for (const request of asked) {
    const reply = records.find(r => r.dir === 'out' && r.seq > request.seq && r.msg?.method === undefined && r.msg?.id === request.msg.id);
    if (!reply || !Object.hasOwn(reply.msg, 'result')) continue;
    const sessionId = request.msg.method === 'session/new' ? reply.msg.result?.sessionId : request.msg.params?.sessionId;
    if (typeof sessionId === 'string') answers.push({ sessionId, t: reply.t });
  }
  const init = records.find(r => r.dir === 'in' && r.msg?.method === 'initialize');
  const initReply = init && records.find(r => r.dir === 'out' && r.seq > init.seq && r.msg?.method === undefined && r.msg?.id === init.msg.id)?.msg?.result;
  const version = (initReply?.agentInfo ?? initReply?._meta?.agentInfo)?.version;
  return { base, observed, records, asked: asked.length > 0, answers, version: typeof version === 'string' ? version : undefined };
}

/** The tap process each emitter `process` line belongs to (TRUST-DESIGN-1024 s3 JOIN): the one holding the latest answered session
 * request for the line's sessionId at or before the line's `at`. A tie between two taps leaves the line unmatched. */
export function joinProcessLines(taps, lines) {
  return lines.map(line => {
    let best = [], bestT = -Infinity;
    for (const tap of taps) for (const answer of tap.answers) {
      const t = time(answer.t);
      if (answer.sessionId !== line.sessionId || !(t <= time(line.at))) continue;
      if (t > bestT) { best = [tap]; bestT = t; } else if (t === bestT && !best.includes(tap)) best.push(tap);
    }
    return best.length === 1 ? best[0] : undefined;
  });
}

const HOOKS_LIST = '_fuigo/hooks/list';
const TAP_ID = /^trust-tap-/;
const TRUST_REQUEST = /^(?:_)?fuigo\/folder_trust\/request$/;

/** Pair probes inside one tap process before publishing any capture files. */
function projectTrustReadings(records, decision, stoppedAt, id) {
  const refuse = () => fail(`${id}: projectTrusted must match in both readings around the prompt; run the case again`);
  const prompts = [], probeIds = new Map(), trustIds = new Set(), replies = new Map();
  for (const [at, { dir, msg }] of records.entries()) {
    if (!msg) continue;
    if (typeof msg.id === 'string' && TAP_ID.test(msg.id)) {
      if (!probeIds.has(msg.id)) probeIds.set(msg.id, []);
      probeIds.get(msg.id).push({ at, dir, msg });
    }
    if (dir === 'in' && msg.method === 'session/prompt') prompts.push({ at, msg });
    if (dir === 'out' && TRUST_REQUEST.test(msg.method ?? '')) trustIds.add(msg.id);
    if (dir === 'out' && msg.method === undefined && msg.id !== undefined) {
      if (!replies.has(msg.id)) replies.set(msg.id, []);
      replies.get(msg.id).push(at);
    }
  }
  const probes = [...probeIds.values()].map(group => {
    const [request, reply] = group;
    if (group.length !== 2 || request.dir !== 'in' || request.msg.method !== HOOKS_LIST || reply.dir !== 'out'
      || reply.msg.method !== undefined || !Object.hasOwn(reply.msg, 'result') || Object.hasOwn(reply.msg, 'error')
      || !reply.msg.result || Object.hasOwn(reply.msg.result, 'projectTrusted')
      || typeof reply.msg.result.result?.projectTrusted !== 'boolean') refuse();
    return { asked: request.at, answered: reply.at, sessionId: request.msg.params?.sessionId,
      trusted: reply.msg.result.result.projectTrusted };
  });
  if (prompts.length > 0 && decision !== 'trust' && decision !== 'reject') refuse();
  const expected = decision === 'trust';
  const matches = (probe, sessionId) => probe?.sessionId === sessionId && probe?.trusted === expected;
  let cursor = 0, last = -1, verified;
  for (const [i, { at, msg }] of prompts.entries()) {
    const sessionId = msg.params?.sessionId, next = prompts[i + 1]?.at ?? records.length;
    const before = probes[cursor++];
    if (typeof sessionId !== 'string' || !sessionId || !matches(before, sessionId) || before.asked <= last || before.answered >= at
      || records.slice(before.answered + 1, at).some(r => r.dir === 'in' && r.msg?.method === undefined && trustIds.has(r.msg?.id))) refuse();
    const answers = (replies.get(msg.id) ?? []).filter(reply => reply > at && reply < next);
    verified = { before: before.trusted };
    if (answers.length === 0 && next === records.length && Number.isFinite(time(stoppedAt))) break;
    const answer = records[answers[0]]?.msg, after = probes[cursor++];
    const nextInbound = records.findIndex((record, index) => index > answers[0] && record.dir === 'in');
    if (answers.length !== 1 || Object.hasOwn(answer, 'error') === Object.hasOwn(answer, 'result') || !matches(after, sessionId)
      || after.asked !== nextInbound || after.answered >= next) refuse();
    verified.after = after.trusted;
    last = after.answered;
  }
  if (cursor !== probes.length) refuse();
  return verified;
}

/** Merges one case (`merge --raw --target --case --dir`). Runs after close-case, with Murage quit and every tap exited. */
export function mergeTrustCase({ rawDir, target, id, dir }) {
  if (!rawDir || !dir) fail('--raw and --dir are required');
  if (!Object.hasOwn(FUIGO_TARGET_OSES, target ?? '')) fail('--target must be a release target');
  if (!TRUST_V3_CASES.includes(id)) fail(`unknown case ${id}`);
  // The case driver's lock: a case-start or case-next never interleaves with this read and write of the packet.
  const lock = join(rawDir, '.case-driver.lock');
  let fd;
  try { fd = openSync(lock, 'wx'); } catch (error) { if (error.code === 'EEXIST') fail(`a case-driver run holds ${lock}`); throw error; }
  try { return mergeLocked({ rawDir, target, id, dir }); } finally { closeSync(fd); rmSync(lock, { force: true }); }
}

function mergeLocked({ rawDir, target, id, dir }) {
  const file = join(rawDir, `${target}.json`);
  let row;
  try { row = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { fail(`${target}.json is unreadable: ${error.message}`); }
  const spec = row?.trustV3?.cases?.[id];
  if (!Array.isArray(spec?.processes) || !spec.processes.length) fail(`${id} was not started on ${target}`);
  // Every source file is read once: the bytes the merge parses are the bytes it copies, so a writer appending between two reads
  // can never publish a copy the merge did not check, such as a half-written last line (ASTRA :20634).
  const snapshot = new Map();
  const source = path => { if (!snapshot.has(path)) snapshot.set(path, readFileSync(path)); return snapshot.get(path); };
  const names = readdirSync(dir);
  const taps = names.filter(n => n.startsWith('proc-') && n.endsWith('.observation.json')).map(n => readTap(source, dir, n))
    .sort((a, b) => time(a.observed.createdAt) - time(b.observed.createdAt));
  // A tap without a readable start lies in no window, so it could never be counted: it refuses every case (Fable r24 Medium 1).
  if (taps.some(tap => !Number.isFinite(time(tap.observed?.createdAt)))) fail('a tap observation has no readable createdAt; run the case again');
  const emitter = names.filter(n => /^murage-.*\.jsonl$/.test(n)).sort()
    .map(n => ({ name: n, lines: jsonLines(source, join(dir, n), n) }));
  // W10: a `decided` with no earlier `registered` partner in its emitter file refuses the case (design s3 REFUSALS).
  for (const e of emitter) {
    if (e.lines.some((l, i) => l?.kind === 'decided' && !e.lines.slice(0, i).some(r => r?.kind === 'registered' && r.requestKey === l.requestKey))) fail(`${e.name}: a decided line has no registered request; run the case again`);
  }
  const processLines = emitter.flatMap(e => e.lines.flatMap((line, at) => line?.kind === 'process' ? [{ ...line, file: e, index: at }] : []));
  // A process line without a readable time can join nothing and lies in no window: it refuses every case (Astra r24 pass 3).
  if (processLines.some(l => !Number.isFinite(time(l.at)))) fail('an emitter process line has no readable time; run the case again');
  const owners = joinProcessLines(taps, processLines);
  // Every window ends at the next process start of any case in this row, so a capture dir shared by later cases never adds their
  // taps or lines to this case's last window (Astra r24 :20388). A line joining no tap before the first start is in no case's window.
  const starts = Object.values(row.trustV3.cases).flatMap(c => (c?.processes ?? []).map(p => time(p.startedAt))).filter(Number.isFinite);
  const early = processLines.filter((l, i) => owners[i] === undefined && time(l.at) < Math.min(...starts)).length;
  if (early) fail(`${early} emitter process line(s) before the first case start join no engine session; run the capture again in a new capture dir`);
  const out = join(rawDir, target);
  // Every refusal comes before any file is touched: the files are written only once each process has joined, so a refused
  // re-merge leaves the earlier merge and the row pointing at it intact (Astra r25 pass 1, ASTRA :20480).
  const writes = [];
  // Sources are read here, so a missing or unreadable one (a directory, no permission) refuses before the write phase (Astra r25 pass 2).
  const copy = (src, name) => {
    let bytes;
    try { bytes = source(src); } catch (error) { fail(`${src} is unreadable: ${error.message}; run the case again`); }
    writes.push([name, bytes]);
  };
  const captures = new Map();
  const put = (name, value) => writes.push([name, `${JSON.stringify(value, null, 2)}\n`]);
  // Each merge writes new names (generation g, one above every file of this case in the folder, an unfinished merge's included), so
  // an I/O failure while writing never touches a file the row names (ASTRA :20574). Case ids hold no regex characters. Any case counts:
  // on Windows and macOS UNPICKED-m1-p1.* is the file a row names as unpicked-m1-p1.* (Astra on trustcases 7775d2ba8f, D-r29-1 class).
  const ours = new RegExp(`^${id}-(?:m(\\d+)-)?p\\d+\\.`, 'i');
  const earlier = existsSync(out) ? readdirSync(out).filter(n => ours.test(n)) : [];
  const g = 1 + Math.max(0, ...earlier.map(n => Number(ours.exec(n)[1] ?? 0)));
  // The first merge runs right after close-case (runbook step 5) and stamps the case end: a later case run again (its old start
  // replaced in the row) can never put its old taps in this case's last window on a re-merge (Astra r25 pass 1, D-r25-2).
  const end = Number.isFinite(time(spec.mergedAt)) ? time(spec.mergedAt) : Infinity;
  const entries = spec.processes.map((proc, n) => {
    const from = time(proc.startedAt), until = Math.min(...starts.filter(t => t > from), end);
    // The case process is the one engine session started between this case-start/case-next and the next one. A tap that asked
    // for a session counts even unanswered (stopped before the answer, design s3): the case is run again, never a quiet retry.
    const inWindow = taps.filter(tap => tap.asked && time(tap.observed.createdAt) >= from && time(tap.observed.createdAt) < until);
    if (inWindow.length !== 1) fail(`${id} process ${n + 1}: ${inWindow.length} engine sessions started in its window; run the case again`);
    const tap = inWindow[0];
    const mine = processLines.filter((_, i) => owners[i] === tap);
    if (mine.length !== 1) fail(`${id} process ${n + 1}: ${mine.length} emitter process lines join ${tap.base}; run the case again`);
    // A process line inside this window that joins no tap (no match or a tie) refuses the case, even when the window's tap has its own.
    const stray = processLines.filter((l, i) => owners[i] === undefined && time(l.at) >= from && time(l.at) < until).length;
    if (stray) fail(`${id} process ${n + 1}: ${stray} emitter process line(s) in its window join no engine session; run the case again`);
    const line = mine[0], lines = line.file.lines, ofTurn = l => l?.threadId === line.threadId && l.turnId === line.turnId;
    const observed = { ...tap.observed };
    for (const key of ['instanceId', 'generation', 'threadId', 'turnId', 'prewarm', 'key', 'home', 'destination', 'providerRouted', 'managedDesk']) observed[key] = line[key];
    if (tap.version !== undefined) observed.version = tap.version;
    observed.cards = lines.filter(l => l?.kind === 'card' && ofTurn(l)).length;
    observed.successNotices = lines.filter(l => l?.kind === 'notice' && ofTurn(l) && l.trusted === true).length;
    const stop = lines.find(l => l?.kind === 'stop' && ofTurn(l));
    if (stop) observed.stoppedAt = stop.at;
    delete observed.projectTrusted;
    const readings = projectTrustReadings(tap.records, TRUST_CASE_RUNBOOK[id].answers[n], observed.stoppedAt, id);
    if (readings && tap.observed.faults?.length) fail(`${id}: a tap fault interrupts the projectTrusted proof`);
    if (readings) observed.projectTrusted = readings;
    const seed = lines.find(l => l?.kind === 'seed' && ofTurn(l));
    if (seed) observed.seedProjection = { complete: seed.complete, rejectCount: seed.rejectCount };
    const read = lines.slice(0, line.index).findLast(l => l?.kind === 'authority-read');
    if (read) observed.authorityRead = { path: read.path, error: read.error };
    // A killed tap has no exitedAt: its exit is the emitter's `exit` line for the session, before the session's next process line.
    if (observed.exitedAt === undefined) {
      const later = lines.slice(line.index + 1), next = later.findIndex(l => l?.kind === 'process' && l.sessionId === line.sessionId);
      const exit = (next < 0 ? later : later.slice(0, next)).find(l => l?.kind === 'exit' && l.sessionId === line.sessionId);
      if (exit) Object.assign(observed, { exitedAt: exit.at, exitCode: exit.code, exitSignal: exit.signal });
    }
    const after = taps[taps.indexOf(tap) + 1];
    if (after) observed.nextInvocationAt = after.observed.createdAt;
    const prefix = `${id}-m${g}-p${n + 1}`, entry = { ...proc, transcript: `${prefix}.transcript.jsonl`, observation: `${prefix}.observation.json`, capture: line.file.name };
    if (id === 'cloud-routed') delete entry.modelInputs;
    copy(join(dir, `${tap.base}.jsonl`), entry.transcript);
    put(entry.observation, observed);
    // One copy per emitter file, shared by every process that joined it: the release gate refuses two listed files with the same
    // bytes (fuigo-bump.mjs:579), so a pair case never gets two copies. Its name is picked after every process has joined.
    if (!captures.has(line.file.name)) {
      try { captures.set(line.file.name, source(join(dir, line.file.name))); } catch (error) { fail(`${line.file.name} is unreadable: ${error.message}; run the case again`); }
    }
    if (line.authority) { entry.authority = `${prefix}.authority.json`; put(entry.authority, line.authority); }
    else delete entry.authority;
    const manifestFile = join(dir, `${tap.base}.stores.json`);
    delete entry.stores;
    if (existsSync(manifestFile)) {
      let manifest;
      try { manifest = JSON.parse(readFileSync(manifestFile, 'utf8')); } catch (error) { fail(`${tap.base}.stores.json is unreadable: ${error.message}`); }
      entry.stores = {};
      for (const kind of KINDS) {
        const { path: _source, before, after: afterName, ...facts } = manifest[kind] ?? {};
        const pair = { ...facts };
        for (const [side, name] of [['before', before], ['after', afterName]]) {
          if (typeof name !== 'string') continue;
          pair[side] = `${prefix}.${kind}.${side}`;
          copy(join(dir, name), pair[side]);
        }
        entry.stores[kind] = pair;
      }
    }
    return entry;
  });
  // The row is the one commit: it is renamed into place after every new file is written. A failed write removes what this merge
  // wrote and keeps the earlier merge; a merge killed midway leaves only unnamed files, which the next merge removes.
  // A capture copy a row names is never written again (ASTRA :20719): a copy with the same bytes is shared, other bytes get a new
  // name (generation g of this case), so other cases' rows and a failed or killed merge keep every byte they name.
  const listed = existsSync(out) ? readdirSync(out) : [], copies = listed.filter(n => CAPTURE.test(n));
  // On Windows and macOS two names differing only in case are one file, so every name in the folder is taken in any case (Astra r28
  // pass 3, r29 pass 1). Only ASCII names are accepted: there every such disk folds case alike, with no Unicode normalization (r29 pass 2).
  const odd = [...listed, ...captures.keys()].find(n => /[^\x20-\x7e]/.test(n));
  if (odd) fail(`${JSON.stringify(odd)} is not an ASCII file name; run the capture again in a new capture dir`);
  // The checker opens a capture by the exact name the row lists (fuigo-trust-evidence-v3.mjs:130), so another case naming a copy the
  // folder does not hold under that spelling (it lists murage-abc.jsonl, the folder holds murage-Abc.jsonl) refuses (Astra r30 pass 1).
  const lost = Object.entries(row.trustV3.cases).filter(([other]) => other !== id)
    .flatMap(([other, c]) => (c?.processes ?? []).map(p => p?.capture).filter(n => typeof n === 'string' && !listed.includes(n)).map(n => `${other} names ${n}`));
  // Every such case is named: two broken cases would each refuse because of the other, so the way out is named too (r30 self-review).
  if (lost.length) fail(`${lost.join('; ')}: not in the packet folder under that exact name; merge each of those cases again, or run case-start for it if that merge refuses too`);
  const named = new Map(), taken = new Set(listed), clash = name => [...taken].some(t => t.toLowerCase() === name.toLowerCase());
  for (const [src, bytes] of captures) {
    let name = copies.find(n => readFileSync(join(out, n)).equals(bytes));
    if (!name) {
      name = src;
      for (let k = 0; clash(name); k++) name = `${src.slice(0, -'.jsonl'.length)}.${id}-m${g}${k ? `-${k}` : ''}.jsonl`;
      taken.add(name); writes.push([name, bytes]);
    }
    named.set(src, name);
  }
  for (const entry of entries) entry.capture = named.get(entry.capture);
  mkdirSync(out, { recursive: true });
  const temp = join(rawDir, `.${target}.json.merge-tmp`), written = [];
  try {
    for (const [name, bytes] of writes) { written.push(name); writeFileSync(join(out, name), bytes); }
    spec.processes = entries;
    spec.mergedAt ??= new Date().toISOString();
    writeFileSync(temp, `${JSON.stringify(row, null, 2)}\n`);
    renameSync(temp, file);
  } catch (error) {
    for (const name of written) rmSync(join(out, name), { force: true });
    rmSync(temp, { force: true });
    fail(`writing the merge failed (${error.message}); the earlier merge is kept, run the merge again`);
  }
  // Committed: nothing an earlier merge wrote for this case stays behind.
  for (const name of earlier) rmSync(join(out, name), { force: true });
  // and a capture copy no row names any more (an earlier generation, or left by a killed merge) goes, so the folder lists every file.
  // Every name the row lists is in the folder under that exact spelling (checked above), so names compare exactly (Astra r30 pass 1).
  const kept = new Set(Object.values(row.trustV3.cases).flatMap(c => (c?.processes ?? []).map(p => p?.capture)));
  for (const name of readdirSync(out)) if (CAPTURE.test(name) && !kept.has(name)) rmSync(join(out, name), { force: true });
  return { id, processes: spec.processes.length };
}
