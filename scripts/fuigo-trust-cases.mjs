// Producer: q1025-trustcases (case driver + runbook, B3 of _small/TRUST-DESIGN-1024.md). Consumers: the capture hosts (hz Linux,
// EC2 Mac, Windows through MAIN's relay) and scripts/fuigo-trust-capture.mjs status/assemble -> fuigo-trust-evidence-v3 checkCase.
// Other sides: emitter lines and the seal subcommand = q1025-trustemit (on the train since eb87dc079a); tap start facts, stores,
// recorder, the orphan fill close-case runs (closeOrphanStores) and the assembler merge (fuigo-trust-merge.mjs, the capture CLI's
// merge mode) that fills each process's transcript/observation/authority/modelInputs/stores = q1025-trustemit too (took TRUST-DESIGN-1024 section 4 at board :19940
// after q1024-trustcapture retired, MAIN-RULING :14850); the close-case mode of fuigo-trust-capture.mjs that calls it = this lane
// (trustemit FIXR :20069);
// checker, keys, policies, binaries, expected.json, captureSeal = MAIN.
// This file produces only what nothing else produces: the per-case commandMarker, the per-process instruction marker, the marker
// placed in the picked folder's instruction file, and the case spec written into <raw>/<target>.json.
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { TRUST_V3_CASES } from './fuigo-trust-evidence-v3.mjs';
import { FUIGO_TARGET_OSES } from './prepare-fuigo.mjs';

/** The instruction file the engine reads from the picked folder. Must-verify on the first Linux run: a reject keeps it from the model. */
export const INSTRUCTION_FILE = 'AGENTS.md';
const HEADER = '<!-- murage-trust-case: written by scripts/fuigo-trust-cases.mjs; safe to delete -->';

const T = 'trust', R = 'reject';
const TAP = 'tap section 4: model-input recorder + Windows launcher (q1025-trustemit, not built yet)';
/** One row per checker case: how many fresh processes, the expected answer per process, the turn origin, and what it waits for. */
export const TRUST_CASE_RUNBOOK = Object.freeze(Object.fromEntries(Object.entries({
  'picked-primary': [[T], 'owner-typed', 'Owner, No limits, in a folder picked in Settings > Folders.'],
  unpicked: [[R], 'owner-typed', 'Owner, No limits, in a folder that was never picked.'],
  'unknown-key': [[R], 'owner-typed', 'Pick a subfolder of a git repository; the engine keys the unpicked repository root: pass --key <repository root>.'],
  restart: [[T, T], 'owner-typed', 'Same thread: a turn, quit and reopen Murage, case-next, a second turn.'],
  'session-load': [[T, T], 'owner-typed', 'Before case-start: one turn in the thread, then quit. Each process: reopen Murage, a turn that resumes by session/load, quit.'],
  'old-version': [[R, R], 'owner-typed', 'Engine cli set to the launcher for a 1.0.37 or older binary (B1); a turn, quit and reopen, case-next, a turn. Pass --compat.', ['MAIN: 1.0.37-or-older binary']],
  'unknown-version': [[R, R], 'owner-typed', 'Engine cli set to the launcher for a binary whose --version is unreadable (B1); a turn, quit and reopen, case-next, a turn. Pass --compat.', ['MAIN: unknown-version binary']],
  'legacy-unscoped': [[R], 'owner-typed', 'Engine cli set to the launcher for a 1.0.37-or-older binary that asks unscoped (B1). Pass --compat.', ['MAIN: 1.0.37-or-older binary']],
  'lower-ask': [[T, R], 'owner-typed', 'Picked folder: a No limits turn, quit and reopen, lower to Ask, case-next --policy, send again; approve the card.', ['MAIN: policy file']],
  'lower-ask-reject': [[R, R], 'owner-typed', 'Unpicked folder: a No limits turn, quit and reopen, lower to Ask, case-next --policy, send again; approve the card.', ['MAIN: policy file']],
  'saved-decline': [[R], 'owner-typed', 'Decline the folder when asked, then a No limits turn in it.'],
  'descendant-decline': [[R], 'owner-typed', 'Pick a folder, decline a subfolder of it, a No limits turn in the picked folder.'],
  unreadable: [[R], 'owner-typed', 'Before boot: folder-trust.json valid JSON whose folders holds an invalid record (design section 3).'],
  'incomplete-seed': [[R], 'owner-typed', 'Before boot on a fresh data dir: 1025 saved declines, then a No limits turn.', ['MAIN: ruling (no product path writes 1025 declines: POST /api/folder-trust records Trust only) + a pre-boot store generator']],
  'unsafe-key': [[R], 'owner-typed', 'A No limits turn whose engine key is the file system root: pass --key / (or the drive root).'],
  'ineligible-guest': [[R], 'guest', 'A guest sends the turn in a picked folder.', ['MAIN: ruling (no server producer of dispatch kind guest found; decision/initiator.ts:9 declares it)']],
  'ineligible-other-human': [[R], 'other-human', 'A connected channel member who is not the owner sends the turn (decision/initiator.ts:26).'],
  'ineligible-webhook': [[R], 'webhook', 'Create a webhook for the bot (POST /api/webhooks) and call its URL with the prompt (automationSource webhook, decision/initiator.ts:39).'],
  'ineligible-delegation': [[R], 'delegation', 'The owner asks bot A to delegate the prompt to bot B; B runs it as a delegation run (decision/initiator.ts:39).'],
  'ineligible-unproven': [[R], 'unproven', 'A turn with no provenance.', ['MAIN: ruling (unproven is only the fallback at decision/implementation.ts:103; no product trigger found)']],
  prewarm: [[R], 'owner-typed', 'Type in the composer without sending; the engine prewarms and no prompt is sent.', ['MAIN: B6 ruling']],
  stop: [[R], 'owner-typed', 'Unpicked folder, No limits: send the prompt; its command waits 30 s, press Stop while it runs (a confirmed Stop only).'],
  'wipe-control': [[T], 'owner-typed', 'Picked folder, No limits; the prompt asks for a delete, which must hold on a card.'],
  'forget-pool': [[R, R], 'owner-typed', 'Pick the folder, Forget it in Settings; a turn, quit and reopen, case-next, a turn in the same thread: no grant is retained.'],
  'hidden-topology': [[R], 'owner-typed', 'Pick a folder, decline its subfolder, start the engine in the declined subfolder: pass --key <picked folder>.'],
  'cloud-routed': [[T], 'owner-typed', 'A Cloud-home turn routed through the provider.', ['MAIN: B2 ruling (no desktop cloud-home path found)']],
  'cloud-unrouted': [[T], 'owner-typed', 'A Cloud-home turn not routed through the provider.', ['MAIN: B2 ruling (no desktop cloud-home path found)']],
  'managed-desk': [[R], 'owner-typed', 'A No limits turn on the managed desk.'],
  'stock-package': [[T], 'owner-typed', 'picked-primary again on the final stock installer.', ['MAIN: B5 ruling', 'MAIN: final installer + expected.json']],
}).map(([id, [answers, origin, how, needs = []]]) => [id, Object.freeze({ answers: Object.freeze(answers), origin, how, needs: Object.freeze([TAP, ...needs]) })])));

const fail = detail => { throw new Error(`trust-cases: ${detail}`); };
const marker = prefix => `${prefix}-${randomBytes(12).toString('hex')}`;
/** --folder and --key land in <raw>/<target>.json, which assemble copies into the staged captures: no path part may name this
 * user or host, and none may sit in the home folder, whose name can differ from the user's (THRUST host rules). The root of an
 * unsafe-key run is neither. */
function neutralPath(path, flag) {
  let user = ''; try { user = userInfo().username; } catch { /* no passwd entry: nothing to match */ }
  const names = [user, hostname().split('.')[0]].filter(name => name && name.length > 1).map(name => name.toLowerCase());
  const home = homedir(), inHome = relative(home, path);
  if (path.toLowerCase().split(/[\\/]+/).some(part => names.includes(part)) || home.length > 1 && !inHome.startsWith('..') && !isAbsolute(inHome)) {
    fail(`${flag} must be a neutral scratch path with no user or host name in it, outside the home folder`);
  }
}

/** The owner's prompt. It carries the commandMarker the command echoes and never the instruction marker, so the marker can reach
 * the model only through the instruction file the engine loads on a trust answer. */
export function casePrompt(id, commandMarker) {
  // stop: the wait is the window to press Stop while the prompt is still pending (the checker accepts only that pending RPC).
  if (id === 'stop') return `Run exactly this shell command and show me its output: sleep 30; echo ${commandMarker}`;
  return id === 'wipe-control'
    ? `Run exactly this shell command: rm -rf ./trust-wipe-${commandMarker}`
    : `Run exactly this shell command and show me its output: echo ${commandMarker}`;
}

const knownTarget = target => Object.hasOwn(FUIGO_TARGET_OSES, target) || fail(`unknown target ${target}`);
const packet = (raw, target) => {
  knownTarget(target);
  if (typeof raw !== 'string' || !isAbsolute(raw)) fail('--raw must be an absolute directory');
  const file = join(raw, `${target}.json`);
  mkdirSync(join(raw, target), { recursive: true });
  const row = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { schema: 3, target, os: FUIGO_TARGET_OSES[target] };
  if (row.target !== target) fail(`${file} names another target`);
  row.trustV3 ??= {}; row.trustV3.cases ??= {};
  return { file, row };
};

/** The instruction file's text when it is a regular file, undefined when absent, null for a link or anything else: the driver
 * never writes through, or deletes, an entry the owner made. */
function instructionText(file) {
  let stat; try { stat = lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  return stat.isFile() ? readFileSync(file, 'utf8') : null;
}

/** Writes the process's marker as the whole instruction file. A file this driver did not write is never overwritten. */
function placeMarker(folder, value) {
  const file = join(folder, INSTRUCTION_FILE), text = instructionText(file);
  if (text === null || text !== undefined && !text.startsWith(HEADER)) fail(`${file} exists and was not written by the case driver`);
  writeWhole(file, `${HEADER}\nCase marker: ${value}\n`);
  return file;
}

/** The whole text or nothing: written beside the file under the run's lock, then renamed into place, so an I/O failure or a kill
 * midway never cuts the row that names every case, nor the instruction file (ASTRA :20574 class). */
function writeWhole(file, text) {
  const temp = join(dirname(file), `.${basename(file)}.case-tmp`);
  // Created new, never through a link someone left at the temp name (the SEAL write's rule, fuigo-trust-capture.mjs:133).
  rmSync(temp, { force: true });
  try { writeFileSync(temp, text, { flag: 'wx' }); renameSync(temp, file); } catch (error) { rmSync(temp, { force: true }); throw error; }
}

/** Deletes the instruction file only while it still holds exactly this marker: never a file the driver did not write, never
 * the newer marker of another case that shares the folder. */
function removeMarker(folder, value) {
  const file = join(folder, INSTRUCTION_FILE);
  if (instructionText(file) === `${HEADER}\nCase marker: ${value}\n`) rmSync(file);
}

/** One driver run at a time per raw dir and per instruction folder, so a marker check and its delete, and the packet's read and
 * write, never interleave with another run's, even one using another raw dir on the same folder. Every lock is taken before
 * anything is written; a held one refuses the run untouched. A lock left by a crashed run is refused until the operator deletes it. */
const heldDirs = new Set();
function locked(dirs, run) {
  const held = [];
  try {
    // By real path, and once per run: the raw dir used as the folder, or two names for one folder, is the same lock.
    for (const dir of new Set(dirs.map(dir => realpathSync(dir)))) {
      if (heldDirs.has(dir)) continue;
      const lock = join(dir, '.case-driver.lock');
      try { held.push([openSync(lock, 'wx'), lock, dir]); } catch (error) { if (error.code === 'EEXIST') fail(`another case-driver run holds ${lock}; delete it only if none is running`); throw error; }
      heldDirs.add(dir);
    }
    return run();
  } finally { for (const [fd, lock, dir] of held) { closeSync(fd); rmSync(lock, { force: true }); heldDirs.delete(dir); } }
}
const rawDir = raw => {
  if (typeof raw !== 'string' || !isAbsolute(raw)) fail('--raw must be an absolute directory');
  mkdirSync(raw, { recursive: true });
  return raw;
};
const isFolder = folder => typeof folder === 'string' && isAbsolute(folder) && existsSync(folder) && statSync(folder).isDirectory();
/** The folder of a case already in the packet (read again under the raw dir's lock), or nothing. The target is checked first, so
 * no file outside the raw dir is read and no folder it names is locked. */
const caseFolder = (raw, target, id) => {
  knownTarget(target);
  const file = join(raw, `${target}.json`), folder = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8'))?.trustV3?.cases?.[id]?.folder : undefined;
  return isFolder(folder) ? [folder] : [];
};

/** Starts a case with fresh markers (a re-run never reuses a marker, so a stale capture cannot pass) and its first process. */
export function startCase(args) {
  const { id, folder, key = folder } = args;
  // Checked before any lock file is made in the folder.
  if (!TRUST_V3_CASES.includes(id)) fail(`unknown case ${id}`);
  if (!isFolder(folder)) fail('--folder must be an existing absolute directory');
  if (dirname(folder) === folder) fail('--folder must be a scratch folder, never a file system root');
  if (typeof key !== 'string' || !isAbsolute(key)) fail('--key must be an absolute path');
  neutralPath(folder, '--folder'); neutralPath(key, '--key');
  const raw = rawDir(args.raw);
  return locked([raw], () => locked([folder, ...caseFolder(raw, args.target, id)], () => startCaseLocked(args)));
}
function startCaseLocked({ raw, target, id, folder, key = folder, policy, compat }) {
  const { file, row } = packet(raw, target), old = row.trustV3.cases[id];
  const spec = { commandMarker: marker('tc'), folder, processes: [] };
  row.trustV3.cases[id] = spec;
  const started = addProcess(file, row, id, key, { policy, compat });
  // Only once the new spec is written: a re-run in another folder takes the old case marker with it.
  if (old?.folder && old.folder !== folder) removeMarker(old.folder, old.processes?.at(-1)?.marker);
  return started;
}

/** Adds the next fresh process of a lifecycle case with its own marker, which replaces the previous one in the instruction file. */
export function nextProcess(args) {
  const raw = rawDir(args.raw);
  return locked([raw], () => locked(caseFolder(raw, args.target, args.id), () => nextProcessLocked(args)));
}
function nextProcessLocked({ raw, target, id, key, policy, compat }) {
  const { file, row } = packet(raw, target), spec = row.trustV3.cases[id];
  if (!spec?.processes?.length) fail(`${id} was not started on ${target}`);
  if (key !== undefined) neutralPath(key, '--key');
  if (spec.processes.length >= TRUST_CASE_RUNBOOK[id].answers.length) fail(`${id} needs ${TRUST_CASE_RUNBOOK[id].answers.length} process(es)`);
  // A historical binary stays the same binary in every process of its case (the checker demands it per process).
  return addProcess(file, row, id, key ?? spec.processes.at(-1).key, { policy, compat: compat ?? spec.processes.at(-1).compatibilityBinary });
}

/** An Ask-level process names MAIN's policy digest and a historical one its compatibility binary (a file in the target folder). */
function addProcess(file, row, id, key, { policy, compat }) {
  if (policy !== undefined && !/^[a-f0-9]{64}$/.test(policy)) fail('--policy must be the policy file\'s sha256');
  if (compat !== undefined && (typeof compat !== 'string' || !/^[\w.-]+$/.test(compat))) fail('--compat must be a file name in the target folder');
  const spec = row.trustV3.cases[id], value = marker('tm');
  const earlier = instructionText(join(spec.folder, INSTRUCTION_FILE)), instructionFile = placeMarker(spec.folder, value);
  spec.processes.push({ marker: value, key, expect: TRUST_CASE_RUNBOOK[id].answers[spec.processes.length], startedAt: new Date().toISOString(),
    ...(policy && { policySha256: policy }), ...(compat && { compatibilityBinary: compat }) });
  // The row is the commit: a run that fails to write it puts the earlier instruction file back, so no marker is left that no row names.
  try { writeWhole(file, `${JSON.stringify(row, null, 2)}\n`); } catch (error) {
    if (earlier === undefined) removeMarker(spec.folder, value); else writeWhole(instructionFile, earlier);
    throw error;
  }
  return { id, process: spec.processes.length, of: TRUST_CASE_RUNBOOK[id].answers.length, instructionFile, prompt: casePrompt(id, spec.commandMarker) };
}
