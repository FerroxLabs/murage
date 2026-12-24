// Owner: q1025-trustcases. Drives the real capture CLI (scripts/fuigo-trust-capture.mjs plan | case-start | case-next | close-case | merge | status).
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, hostname, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempDirSync } from '../server/testing/cleanup.ts';
import { looksDestructive } from '../server/auto-approve.ts';
import { TRUST_V3_CASES } from './fuigo-trust-evidence-v3.mjs';
import { writeTapShim } from './fuigo-trust-capture.mjs';

const CLI = fileURLToPath(new URL('./fuigo-trust-capture.mjs', import.meta.url));
const TARGET = 'linux-x64';
const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) removeTempDirSync(dir); });
const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
const json = text => { try { return JSON.parse(text); } catch { return null; } };
const host = () => {
  const dir = mkdtempSync(join(tmpdir(), 'trust-cases-')); dirs.push(dir);
  const raw = join(dir, 'raw'), folder = join(dir, 'picked'); mkdirSync(folder);
  return { raw, folder, packet: () => existsSync(join(raw, `${TARGET}.json`)) ? json(readFileSync(join(raw, `${TARGET}.json`), 'utf8')) : null };
};
const start = (h, id) => json(cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', id, '--folder', h.folder).stdout);
const next = (h, id) => cli('case-next', '--raw', h.raw, '--target', TARGET, '--case', id);
// Copied from the checker so a drift in either is a failure here: positive (evidence-v3.mjs:170) and lifecycle (:256) cases.
const POSITIVE = ['picked-primary', 'restart', 'session-load', 'cloud-routed', 'cloud-unrouted', 'stock-package', 'wipe-control'];
const LIFECYCLE = ['restart', 'session-load', 'lower-ask', 'lower-ask-reject', 'forget-pool', 'old-version', 'unknown-version'];

describe('trust case driver (B3, TRUST-DESIGN-1024)', () => {
  it('W-TC1 plan: one runbook row per checker case, answers and process counts the checker demands', () => {
    const rows = cli('plan').stdout.split('\n').filter(Boolean).map(line => line.split('\t'));
    expect(rows.map(row => row[0])).toEqual([...TRUST_V3_CASES]);
    for (const [id, answers] of rows) {
      const want = answers.split(',').map((_, n) => POSITIVE.includes(id) || id === 'lower-ask' && n === 0 ? 'trust' : 'reject');
      expect(answers.split(','), id).toEqual(want);
      expect(answers.split(',').length >= 2, id).toBe(LIFECYCLE.includes(id));
    }
  });

  it('W-TC2 case-start: checker-grade markers, marker in the instruction file only, packet readable by status', () => {
    const h = host(), out = start(h, 'picked-primary');
    const spec = h.packet()?.trustV3?.cases?.['picked-primary'];
    expect(spec?.commandMarker?.length >= 16 && spec.processes?.[0]?.marker?.length >= 16).toBe(true);
    const { commandMarker, processes: [first] } = spec;
    expect(readFileSync(join(h.folder, 'AGENTS.md'), 'utf8')).toContain(first.marker);
    expect(out.prompt).toContain(commandMarker);
    expect(out.prompt.includes(first.marker) || commandMarker.includes(first.marker) || first.marker.includes(commandMarker)).toBe(false);
    expect(first.key).toBe(h.folder);
    const expected = join(h.raw, 'expected.json'); writeFileSync(expected, JSON.stringify({ targets: { [TARGET]: {} } }));
    const status = cli('status', '--raw', h.raw, '--expected', expected).stdout.split('\t');
    expect([status[2], status[3]]).toEqual(['OWED', `1/${TRUST_V3_CASES.length}`]);
  });

  it('W-TC3 case-next: each fresh process gets its own marker, the instruction file holds only the newest, no extra process', () => {
    const h = host(); start(h, 'restart');
    next(h, 'restart');
    const [one, two] = h.packet()?.trustV3?.cases?.restart?.processes ?? [];
    expect(two?.marker?.length >= 16 && two.marker !== one.marker).toBe(true);
    const file = readFileSync(join(h.folder, 'AGENTS.md'), 'utf8');
    expect([file.includes(two.marker), file.includes(one.marker)]).toEqual([true, false]);
    const third = next(h, 'restart');
    expect(third.stderr).toMatch(/restart needs 2 process/);
    expect(h.packet().trustV3.cases.restart.processes.length).toBe(2);
  });

  it('W-TC4 a re-run never reuses a marker, so a stale capture cannot satisfy it', () => {
    const h = host(); start(h, 'unpicked');
    const before = h.packet()?.trustV3?.cases?.unpicked;
    start(h, 'unpicked');
    const after = h.packet()?.trustV3?.cases?.unpicked;
    expect([after?.commandMarker === before?.commandMarker, after?.processes?.[0]?.marker === before?.processes?.[0]?.marker]).toEqual([false, false]);
    expect([after?.processes?.length, before?.processes?.length]).toEqual([1, 1]);
  });

  it('W-TC5 refuses unknown cases, targets, relative folders and an instruction file it did not write', () => {
    const h = host(), own = join(h.folder, 'AGENTS.md');
    writeFileSync(own, 'the owner wrote this\n');
    const foreign = cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'stop', '--folder', h.folder);
    expect(foreign.stderr).toMatch(/exists and was not written by the case driver/);
    expect(readFileSync(own, 'utf8')).toBe('the owner wrote this\n');
    expect(cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'no-such-case', '--folder', h.folder).stderr).toMatch(/unknown case/);
    expect(cli('case-start', '--raw', h.raw, '--target', 'plan9-x64', '--case', 'stop', '--folder', h.folder).stderr).toMatch(/unknown target/);
    expect(cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'stop', '--folder', 'picked').stderr).toMatch(/existing absolute directory/);
    expect(existsSync(join(h.raw, `${TARGET}.json`))).toBe(false);
    expect(cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'unsafe-key', '--folder', '/', '--key', '/').stderr).toMatch(/never a file system root/);
  });

  it('W-TC6 a key override, the Ask policy digest and the compatibility binary reach each process; malformed ones are refused', () => {
    const h = host(), policy = 'a'.repeat(64), root = join(h.folder, 'repo-root');
    const at = (...more) => cli('case-start', '--raw', h.raw, '--target', TARGET, '--folder', h.folder, ...more);
    at('--case', 'lower-ask', '--key', root);
    cli('case-next', '--raw', h.raw, '--target', TARGET, '--case', 'lower-ask', '--policy', policy);
    const [first, second] = h.packet()?.trustV3?.cases?.['lower-ask']?.processes ?? [];
    expect([first?.key, second?.key, first?.policySha256, second?.policySha256]).toEqual([root, root, undefined, policy]);
    expect(at('--case', 'old-version', '--compat', 'fuigo-1.0.37').status).toBe(0);
    expect(h.packet()?.trustV3?.cases?.['old-version']?.processes?.[0]?.compatibilityBinary).toBe('fuigo-1.0.37');
    expect(at('--case', 'legacy-unscoped', '--compat', '../fuigo').stderr).toMatch(/--compat must be a file name/);
    expect(at('--case', 'lower-ask-reject', '--policy', 'not-a-digest').stderr).toMatch(/--policy must be/);
    expect(cli('case-next', '--raw', h.raw, '--target', TARGET, '--case', 'old-version').status).toBe(0);
    expect(h.packet()?.trustV3?.cases?.['old-version']?.processes?.map(p => p.compatibilityBinary)).toEqual(['fuigo-1.0.37', 'fuigo-1.0.37']);
  });

  it('W-TC7 the stop prompt holds the turn open long enough to press Stop while the prompt is pending', () => {
    const h = host(), out = start(h, 'stop');
    expect(out?.prompt ?? '').toMatch(new RegExp(`sleep [1-9][0-9]+; echo ${h.packet()?.trustV3?.cases?.stop?.commandMarker}$`));
  });

  // Fable 42b2a79553 M1: the only Windows engine shells are PowerShell -Command and a -c shell (server/engine-env.ts:370-371);
  // `sleep N; echo` runs in both and the product's own classifier must card the wipe and nothing else, on every target.
  it('W-TC8 every case prompt is one command the product classifies as the case needs: only wipe-control is destructive', () => {
    for (const target of ['linux-x64', 'win32-x64']) {
      const h = host();
      for (const id of TRUST_V3_CASES) {
        const out = json(cli('case-start', '--raw', h.raw, '--target', target, '--case', id, '--folder', h.folder).stdout);
        const command = (out?.prompt ?? '').replace(/^Run exactly this shell command(?: and show me its output)?: /, '');
        expect([id, target, looksDestructive(command)]).toEqual([id, target, id === 'wipe-control']);
      }
    }
  });

  // Fable M2: the checker demands the origin for ineligible-* and owner proof for every other case (evidence-v3.mjs:172-173,:244).
  it('W-TC9 plan: each row names the turn origin the checker demands', () => {
    const rows = cli('plan').stdout.split('\n').filter(Boolean).map(line => line.split('\t'));
    expect(rows.map(([id, , origin]) => [id, origin])).toEqual(TRUST_V3_CASES.map(id => [id, id.startsWith('ineligible-') ? id.slice('ineligible-'.length) : 'owner-typed']));
  });

  // Fable M3: --folder and --key are written into <raw>/<target>.json, which assemble copies into the staged captures.
  it('W-TC10 a folder or key that names this user or host is refused and nothing is written', () => {
    const names = [userInfo().username, hostname().split('.')[0]].filter(name => name && name.length > 1);
    expect(names.length > 0).toBe(true);
    for (const name of names) {
      const h = host(), named = join(h.folder, name); mkdirSync(named);
      const viaFolder = cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'unpicked', '--folder', named);
      const viaKey = cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'unknown-key', '--folder', h.folder, '--key', named);
      expect([viaFolder.stderr, viaKey.stderr].map(err => /neutral scratch path/.test(err)), name).toEqual([true, true]);
      expect([existsSync(join(h.raw, `${TARGET}.json`)), existsSync(join(named, 'AGENTS.md')), existsSync(join(h.folder, 'AGENTS.md'))]).toEqual([false, false, false]);
      start(h, 'restart');
      const viaNext = cli('case-next', '--raw', h.raw, '--target', TARGET, '--case', 'restart', '--key', named);
      expect([/neutral scratch path/.test(viaNext.stderr), h.packet()?.trustV3?.cases?.restart?.processes?.length], name).toEqual([true, 1]);
    }
    // A Windows profile folder can differ from the user name: nothing under the home folder is accepted either.
    const h = host(), home = mkdtempSync(join(homedir(), 'trust-cases-')); dirs.push(home);
    const inHome = [cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'unpicked', '--folder', home), cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'unknown-key', '--folder', h.folder, '--key', home)];
    expect([...inHome.map(run => /neutral scratch path/.test(run.stderr)), existsSync(join(h.raw, `${TARGET}.json`))]).toEqual([true, true, false]);
  });

  // Fable M4: a re-run in another folder must not leave the old case marker where a later engine could load it.
  it('W-TC11 a re-run of case-start in another folder removes the old marker file it wrote', () => {
    const h = host(), other = join(dirname(h.folder), 'picked-2'); mkdirSync(other);
    start(h, 'unpicked');
    const moved = json(cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'unpicked', '--folder', other).stdout);
    const held = h.packet()?.trustV3?.cases?.unpicked?.processes?.[0]?.marker;
    expect([existsSync(join(h.folder, 'AGENTS.md')), readFileSync(join(other, 'AGENTS.md'), 'utf8').includes(held), moved?.process]).toEqual([false, true, 1]);
    // OPUS M-a: a file the owner wrote in the old folder survives the move.
    const third = join(dirname(h.folder), 'picked-3'); mkdirSync(third);
    cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'stop', '--folder', third);
    writeFileSync(join(third, 'AGENTS.md'), 'the owner wrote this\n');
    cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'stop', '--folder', h.folder);
    expect(existsSync(join(third, 'AGENTS.md')) && readFileSync(join(third, 'AGENTS.md'), 'utf8')).toBe('the owner wrote this\n');
    // ASTRA 253de18282 High: a newer marker of another case in the shared folder survives, and a failed move deletes nothing.
    const shared = join(dirname(h.folder), 'picked-4'); mkdirSync(shared);
    cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'saved-decline', '--folder', shared);
    cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'managed-desk', '--folder', shared);
    const newer = h.packet()?.trustV3?.cases?.['managed-desk']?.processes?.[0]?.marker;
    cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'saved-decline', '--folder', other);
    expect(existsSync(join(shared, 'AGENTS.md')) && readFileSync(join(shared, 'AGENTS.md'), 'utf8').includes(newer)).toBe(true);
    cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'stop', '--folder', other);
    const kept = h.packet()?.trustV3?.cases?.stop?.processes?.[0]?.marker;
    const failed = cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'stop', '--folder', third);
    expect([/not written by the case driver/.test(failed.stderr), h.packet()?.trustV3?.cases?.stop?.folder, existsSync(join(other, 'AGENTS.md')) && readFileSync(join(other, 'AGENTS.md'), 'utf8').includes(kept)]).toEqual([true, other, true]);
    // ASTRA a14fa75080 High: an owner's AGENTS.md symlink is never deleted, even to a copy of the exact marker, nor written through.
    const linked = join(dirname(h.folder), 'picked-5'), saved = join(dirname(h.folder), 'saved.md'); mkdirSync(linked);
    cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'wipe-control', '--folder', linked);
    writeFileSync(saved, readFileSync(join(linked, 'AGENTS.md'))); rmSync(join(linked, 'AGENTS.md'));
    // Fable N2: a stock Windows box without developer mode cannot make links; that row is then not runnable there, never a setup failure.
    try { symlinkSync(saved, join(linked, 'AGENTS.md')); } catch (error) { if (error.code === 'EPERM' && process.platform === 'win32') return; throw error; }
    cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'wipe-control', '--folder', other);
    expect(existsSync(join(linked, 'AGENTS.md')) && lstatSync(join(linked, 'AGENTS.md')).isSymbolicLink()).toBe(true);
    const before = readFileSync(saved, 'utf8');
    const through = cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'prewarm', '--folder', linked);
    expect([/not written by the case driver/.test(through.stderr), readFileSync(saved, 'utf8') === before]).toEqual([true, true]);
  });

  // ASTRA f0042dc979 High: two driver runs never interleave a marker check with its delete (or the packet's read and write).
  it('W-TC12 one case-driver run at a time per raw dir; a held lock refuses the run and touches nothing', () => {
    const h = host(), lock = join(h.raw, '.case-driver.lock'), other = join(dirname(h.folder), 'picked-2'); mkdirSync(other);
    start(h, 'unpicked');
    const before = readFileSync(join(h.raw, `${TARGET}.json`), 'utf8');
    writeFileSync(lock, '');
    const held = [cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'unpicked', '--folder', other), cli('case-next', '--raw', h.raw, '--target', TARGET, '--case', 'unpicked')];
    expect([...held.map(run => /another case-driver run/.test(run.stderr)), existsSync(join(h.folder, 'AGENTS.md')), existsSync(join(other, 'AGENTS.md')), readFileSync(join(h.raw, `${TARGET}.json`), 'utf8') === before]).toEqual([true, true, true, false, true]);
    rmSync(lock);
    expect([cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'unpicked', '--folder', other).status, existsSync(lock)]).toEqual([0, false]);
  });

  // ASTRA 63df58e54c High: a run from ANOTHER raw dir on the same folder never interleaves with a marker check and its delete.
  it('W-TC13 a run holding a folder blocks every other raw dir from writing or deleting its marker; nothing is touched', () => {
    const h = host(), raw2 = join(dirname(h.raw), 'raw-2'), other = join(dirname(h.folder), 'picked-2'); mkdirSync(other);
    const lock = join(h.folder, '.case-driver.lock'), marker = join(h.folder, 'AGENTS.md');
    const packets = () => [h.raw, raw2].map(raw => readFileSync(join(raw, `${TARGET}.json`), 'utf8'));
    start(h, 'unpicked');
    cli('case-start', '--raw', raw2, '--target', TARGET, '--case', 'restart', '--folder', h.folder);
    expect([existsSync(lock), existsSync(join(raw2, `${TARGET}.json`))]).toEqual([false, true]); // both runs released the folder
    const text = readFileSync(marker, 'utf8'), before = packets();
    writeFileSync(lock, '');
    const held = [
      cli('case-start', '--raw', raw2, '--target', TARGET, '--case', 'stop', '--folder', h.folder), // another raw dir writes into the folder
      cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'unpicked', '--folder', other), // a move out deletes from it
      cli('case-next', '--raw', raw2, '--target', TARGET, '--case', 'restart'), // the next process rewrites it
    ];
    expect([...held.map(run => /another case-driver run/.test(run.stderr)), readFileSync(marker, 'utf8') === text, ...packets().map((now, i) => now === before[i]), existsSync(join(other, 'AGENTS.md'))]).toEqual([true, true, true, true, true, true, false]);
    rmSync(lock);
    expect([cli('case-next', '--raw', raw2, '--target', TARGET, '--case', 'restart').status, existsSync(lock)]).toEqual([0, false]);
  });

  // ASTRA 10505b2dee High: a run never contends with its own lock (the raw dir as the folder, or two names for one folder).
  const marker = dir => existsSync(join(dir, 'AGENTS.md')) ? readFileSync(join(dir, 'AGENTS.md'), 'utf8') : '';
  const unlocked = dir => !existsSync(join(dir, '.case-driver.lock'));
  it('W-TC14 one run takes each real folder once: --folder as the raw dir works for case-start and case-next', () => {
    const h = host(); mkdirSync(h.raw);
    const runs = [cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'restart', '--folder', h.raw).status, next(h, 'restart').status];
    expect([...runs, marker(h.raw).includes(h.packet()?.trustV3?.cases?.restart?.processes?.[1]?.marker), unlocked(h.raw)]).toEqual([0, 0, true, true]);
  });

  it('W-TC15 one run takes each real folder once: a move to another name of the same folder works, then case-next', () => {
    const h = host(), alias = join(dirname(h.folder), 'alias');
    start(h, 'session-load');
    // Needs a directory link; a stock Windows box without developer mode cannot make one (W-TC14 still runs there).
    try { symlinkSync(h.folder, alias, 'dir'); } catch (error) { if (error.code === 'EPERM' && process.platform === 'win32') return; throw error; }
    const runs = [cli('case-start', '--raw', h.raw, '--target', TARGET, '--case', 'session-load', '--folder', alias).status, next(h, 'session-load').status];
    expect([...runs, marker(h.folder).includes(h.packet()?.trustV3?.cases?.['session-load']?.processes?.[1]?.marker), unlocked(h.raw), unlocked(h.folder)]).toEqual([0, 0, true, true, true]);
  });

  // FABLE b06bc168aa Medium: --target is checked before any packet is read or any folder is locked, so a crafted target never
  // reaches a file outside the raw dir (base read <raw>/../<x>.json first: its parse error or its folder's lock answered instead).
  it('W-TC16 an unknown --target is refused before any file outside the raw dir is read or any folder is locked', () => {
    const h = host(); mkdirSync(h.raw);
    const outside = join(dirname(h.raw), 'outside.json'), lock = join(h.folder, '.case-driver.lock');
    // FABLE 81f53f2c0e Medium: the 'free' row is a packet the driver would accept but for its target, with no lock held, so the
    // target check alone keeps the run from rewriting the outside file and marking the folder (columns 4 and 6 discriminate).
    const free = JSON.stringify({ target: '../outside', trustV3: { cases: { restart: { folder: h.folder, processes: [{ marker: 'tm-x' }] } } } });
    const rows = [['not json', '', 'unpicked'], [JSON.stringify({ trustV3: { cases: { unpicked: { folder: h.folder } } } }), 'held', 'unpicked'], [free, '', 'restart', 'free']];
    const seen = rows.map(([text, held, id, name]) => {
      writeFileSync(outside, text); if (held) writeFileSync(lock, '');
      const runs = [cli('case-start', '--raw', h.raw, '--target', '../outside', '--case', id, '--folder', h.folder), cli('case-next', '--raw', h.raw, '--target', '../outside', '--case', id)];
      // FABLE 2c6b9ac19d Medium: each refusal must also exit 1, the status the operator's shell sees.
      const row = [name || held || 'parse', ...runs.map(run => /unknown target \.\.\/outside/.test(run.stderr) && run.status === 1), readFileSync(outside, 'utf8') === text, existsSync(lock) === !!held, marker(h.folder) === ''];
      rmSync(lock, { force: true });
      return row;
    });
    // The whole table in the message, so a receipt shows every row and command, not only the first diff line.
    expect(seen, JSON.stringify(seen)).toEqual([['parse', true, true, true, true, true], ['held', true, true, true, true, true], ['free', true, true, true, true, true]]);
  });

  // OPUS-SELF r7/r8 Medium: W-TC16 cannot see a read of the outside file whose parse error is swallowed before the target check.
  // Here the outside file is a FIFO with no writer, so any open of it hangs until the run is killed, whatever the reader catches.
  it('W-TC17 an unknown --target never opens a file outside the raw dir, even one whose error would be swallowed', () => {
    // A stock Windows box has no FIFO; W-TC16 still runs there.
    if (process.platform === 'win32') return;
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 4000, killSignal: 'SIGKILL' });
    // One host per command: a run killed while hung would leave its raw-dir lock and refuse the next for another reason.
    const seen = ['case-start', 'case-next'].map(mode => {
      const h = host(); mkdirSync(h.raw);
      const outside = join(dirname(h.raw), 'outside.json');
      expect(spawnSync('mkfifo', [outside]).status).toBe(0);
      const out = run(mode, '--raw', h.raw, '--target', '../outside', '--case', 'restart', ...(mode === 'case-start' ? ['--folder', h.folder] : []));
      return [mode, out.status, out.signal, /unknown target \.\.\/outside/.test(out.stderr), lstatSync(outside).isFIFO()];
    });
    expect(seen, JSON.stringify(seen)).toEqual([['case-start', 1, null, true, true], ['case-next', 1, null, true, true]]);
  }, 20000);

  // H09 (LEDGER-1026): the emitter (E1 and E2: authority-read, seed, stop) is on the train since q1025-trustemit eb87dc079a, so no
  // plan row may still send the operator to wait for it; every row keeps its needs column and the tap need that is still open.
  it('W-TC18 plan: no case still waits on the emitter now that it is on the train', () => {
    const rows = cli('plan').stdout.split('\n').filter(Boolean).map(line => line.split('\t'));
    expect(rows.filter(row => row.length === 5 && row[4].includes('tap section 4') && !/\bemitters?\b|\bE[12]\b/i.test(row[4])).map(row => row[0])).toEqual([...TRUST_V3_CASES]);
  });

  // H09 (LEDGER-1026): q1025-trustemit took TRUST-DESIGN-1024 section 4 (tap, close-case) and the assembler merge (board :19940,
  // after q1024-trustcapture retired), so no plan row may still tell the operator that need has no owner.
  it('W-TC19 plan: the open tap need names its owner on every case', () => {
    const rows = cli('plan').stdout.split('\n').filter(Boolean).map(line => line.split('\t'));
    expect(rows.filter(row => row.length === 5 && row[4].includes('tap section 4') && row[4].includes('q1025-trustemit') && !/no[ -]owner/i.test(row[4])).map(row => row[0])).toEqual([...TRUST_V3_CASES]);
  });

  // H09 (LEDGER-1026): the assembler merge is the capture CLI's merge mode since q1025-trustemit 4ac5228968 (FIXR :20377), so no
  // plan row may still send the operator to wait for it; every row keeps the recorder need that is still open. One assertion, so
  // a CLI without the merge mode and a stale plan both fail here.
  it('W-TC21 plan: no case still waits on the assembler merge now that the CLI serves it; the recorder need stays', () => {
    const rows = cli('plan').stdout.split('\n').filter(Boolean).map(line => line.split('\t'));
    const h = host(); mkdirSync(h.raw);
    const merge = cli('merge', '--raw', h.raw, '--target', TARGET, '--case', 'stop', '--dir', h.folder);
    expect({ served: /^trust-merge: /.test(merge.stderr), waiting: rows.filter(row => row.length === 5 && row[4].includes('tap section 4') && row[4].includes('recorder') && !/assembler|\bmerge\b/i.test(row[4])).map(row => row[0]) })
      .toEqual({ served: true, waiting: [...TRUST_V3_CASES] });
  });
});

// TRUST-DESIGN-1024 s4:150 ORPHAN-AFTER, the close-case half: a tap killed before close (Stop, Windows Job) whose case ends with
// no later tap start in that capture dir gets its store `after` only from `close-case` (trustemit NEXT item 1, FIXR :20069).
// A stand-in agent: answers session/new with its pid, then asks folder trust, so the test knows both pids before it kills them.
const AGENT = `#!${process.execPath}
if (process.argv.includes('--version')) { process.stdout.write('fuigo 1.0.48\\n'); process.exit(0); }
process.stdin.on('data', chunk => { if (String(chunk).includes('session/new')) process.stdout.write(JSON.stringify({ id: 1, result: { sessionId: 's1', _meta: { pid: process.pid } } }) + '\\n' + JSON.stringify({ id: 'trust-1', method: '_fuigo/folder_trust/request', params: { workspace: '/fixture/workspace' } }) + '\\n'); });
`;
const gone = pid => new Promise(done => { const poll = () => { try { process.kill(pid, 0); setTimeout(poll, 20); } catch { done(); } }; poll(); });
describe('close-case (TRUST-DESIGN-1024 s4:150 ORPHAN-AFTER)', () => {
  // The fixture needs the POSIX shim (writeTapShim refuses win32 until trustemit's s5 fuigo.exe launcher exists, the same reason the
  // tap suite is linux+mac in ci/gate-tests.txt); the rest of this suite stays on Windows, so only this witness is skipped there.
  it.skipIf(process.platform === 'win32')('W-TC20 close-case fills the store after of a tap killed before close, with the bytes at case end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trust-close-')); dirs.push(dir);
    const cap = join(dir, 'cap'), dataDir = join(dir, 'data'), ownerHome = join(dir, 'owner'), seedHome = join(dir, 'seed'), real = join(dir, 'agent.mjs');
    for (const d of [dataDir, ownerHome, seedHome]) mkdirSync(d);
    writeFileSync(real, AGENT); chmodSync(real, 0o755);
    writeFileSync(join(dataDir, 'folder-trust.json'), '{"folders":{"A":1}}');
    writeFileSync(join(ownerHome, 'trusted_folders.toml'), 'own = 1\n');
    const shim = writeTapShim({ real, dir: cap, shimDir: join(dir, 'bin'), dataDir, ownerHome });
    // Murage spawns the shim; the tap is SIGKILLed once the agent asked trust, then its agent dies too (a Stop).
    const killed = await new Promise(resolve => {
      const child = spawn(shim, ['agent', 'stdio'], { env: { FUIGO_HOME: seedHome }, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; if (out.includes('trust-1') && child.exitCode === null && !child.killed) child.kill('SIGKILL'); });
      child.on('close', (code, signal) => resolve({ signal, out }));
      child.stdin.write(`${JSON.stringify({ id: 1, method: 'session/new', params: { cwd: '/fixture/workspace' } })}\n`);
    });
    const agentPid = JSON.parse(killed.out.split('\n')[0]).result._meta.pid;
    try { process.kill(agentPid, 'SIGKILL'); } catch { /* agent already ended */ }
    await gone(agentPid);
    const [manifestName] = readdirSync(cap).filter(name => name.endsWith('.stores.json'));
    const before = JSON.parse(readFileSync(join(cap, manifestName), 'utf8'));
    expect([killed.signal, before.murage.after], 'setup: the tap was killed before close and left no after').toEqual(['SIGKILL', undefined]);
    // The stores move after the kill and before the case ends; no later process starts in this capture dir.
    writeFileSync(join(dataDir, 'folder-trust.json'), '{"folders":{"A":1,"B":2}}');
    writeFileSync(join(seedHome, 'trusted_folders.toml'), 'seed = 2\n');
    const closed = cli('close-case', '--dir', cap);
    const m = JSON.parse(readFileSync(join(cap, manifestName), 'utf8'));
    const afters = ['murage', 'own', 'seed'].map(kind => typeof m[kind].after === 'string' ? readFileSync(join(cap, m[kind].after), 'utf8') : `no after (exit ${closed.status}: ${closed.stderr.trim()})`);
    expect(afters).toEqual(['{"folders":{"A":1,"B":2}}', 'own = 1\n', 'seed = 2\n']);
    expect(closed.status, closed.stderr).toBe(0);
  }, 20000);
});

describe('case-next writes whole files (trustemit owner note :20846, ASTRA :20574 class)', () => {
  // trustemit owner note :20846 (2), ASTRA :20574 class: case-next rewrote <raw>/<target>.json in place, so an I/O failure mid-write
  // cut the row that names every started and merged case; the instruction file was rewritten the same way. One row per SITES.md site.
  /** The real capture CLI under a file-size limit of `blocks` (sh ulimit -f): a write past it fails with EFBIG (node ignores SIGXFSZ),
   * the error a full disk (ENOSPC) gives on the same writeFileSync. */
  const limited = (blocks, ...args) => spawnSync('/bin/sh', ['-c', `trap '' XFSZ; ulimit -f ${blocks} && exec "$0" "$@"`,
    process.execPath, CLI, ...args], { encoding: 'utf8' });
  const limitedNext = (h, id, blocks) => limited(blocks, 'case-next', '--raw', h.raw, '--target', TARGET, '--case', id);
  /** Pads the row past one block with another case, so the row write fails under ulimit -f 1 and the marker write does not. */
  const padRow = rowFile => {
    const row = JSON.parse(readFileSync(rowFile, 'utf8'));
    row.trustV3.cases['unknown-key'] = { folder: 'x'.repeat(4096), processes: [] };
    writeFileSync(rowFile, `${JSON.stringify(row, null, 2)}\n`);
  };
  const WHOLE = /^<!-- murage-trust-case: [^\n]* -->\nCase marker: \S{16,}\n$/;
  // Read inside the assertion: a file a wrong run deleted is null there, never a throw before the assertion.
  const text = file => existsSync(file) ? readFileSync(file, 'utf8') : null;
  // POSIX only: sh ulimit -f and symlinks; the failed write is the real EFBIG, so a shell or CLI that never ran cannot pass.
  it.skipIf(process.platform === 'win32').each([['row file (addProcess)', 'row'], ['instruction file (placeMarker)', 'marker']])('W-TC22 an I/O failure in case-next keeps the whole %s', (_name, site) => {
    const h = host(), rowFile = join(h.raw, `${TARGET}.json`), markerFile = join(h.folder, 'AGENTS.md');
    start(h, 'restart');
    // row: the marker (about 100 bytes) fits under one block, the row (padded by another case) does not. marker: no byte fits.
    const blocks = site === 'row' ? 1 : 0;
    if (site === 'row') padRow(rowFile);
    const before = [readFileSync(rowFile, 'utf8'), readFileSync(markerFile, 'utf8')];
    expect([site === 'marker' || before[0].length > 4096, WHOLE.test(before[1])], 'the row is larger than the limit, the marker is whole').toEqual([true, true]);
    const run = limitedNext(h, 'restart', blocks);
    // The row is the commit: it still names the earlier process, and the instruction file holds that process's marker again (r32: a
    // failed row write put the earlier marker back, so no marker is left that no row names).
    expect([run.status !== 0 && /EFBIG/.test(run.stderr), text(rowFile) === before[0], text(markerFile) === before[1]], `the failed case-next keeps the row and the marker whole (${run.stderr.trim()})`).toEqual([true, true, true]);
    expect([h.raw, h.folder].flatMap(dir => readdirSync(dir).filter(n => n.endsWith('.case-tmp') || n === '.case-driver.lock')), 'nothing is left behind').toEqual([]);
    expect([next(h, 'restart').status, h.packet()?.trustV3?.cases?.restart?.processes?.length, h.packet()?.trustV3?.cases?.['unknown-key']?.folder?.length], 'the next case-next commits and keeps every other case').toEqual([0, 2, site === 'row' ? 4096 : undefined]);
  });
  // r31 self-review Low: case-start in a new folder placed the marker, then failed the row write, so the new folder kept an instruction
  // file no row names, and no later run deletes it (removeMarker follows the row's folder). The failed run takes its marker with it.
  it.skipIf(process.platform === 'win32')('W-TC24 an I/O failure in case-start leaves no marker in the new folder', () => {
    const h = host(), rowFile = join(h.raw, `${TARGET}.json`), moved = join(dirname(h.folder), 'moved');
    start(h, 'restart'); padRow(rowFile); mkdirSync(moved);
    const before = [readFileSync(rowFile, 'utf8'), readFileSync(join(h.folder, 'AGENTS.md'), 'utf8')];
    const run = limited(1, 'case-start', '--raw', h.raw, '--target', TARGET, '--case', 'restart', '--folder', moved);
    expect([run.status !== 0 && /EFBIG/.test(run.stderr), text(rowFile) === before[0], text(join(h.folder, 'AGENTS.md')) === before[1], readdirSync(moved)], `the failed case-start leaves the new folder empty (${run.stderr.trim()})`).toEqual([true, true, true, []]);
  });
  // Opus self-review r31: the temp name is fixed, so a link left there (a killed run's, or planted) must never carry the write to
  // the file it points at, and the next run replaces it (runbook :31; base never touched it, so the link stayed).
  it.skipIf(process.platform === 'win32').each([['row file', 'raw', `.${TARGET}.json.case-tmp`], ['instruction file', 'folder', '.AGENTS.md.case-tmp']])('W-TC23 a link at the %s temp name is replaced, never written through', (_name, dir, temp) => {
    const h = host(), owner = join(dirname(h.raw), 'owner-file');
    start(h, 'restart'); writeFileSync(owner, 'owner bytes\n'); symlinkSync(owner, join(h[dir], temp));
    const run = next(h, 'restart');
    expect([run.status, readFileSync(owner, 'utf8'), lstatSync(join(h[dir], dir === 'raw' ? `${TARGET}.json` : 'AGENTS.md')).isFile(), h.packet()?.trustV3?.cases?.restart?.processes?.length, existsSync(join(h[dir], temp)) || readdirSync(h[dir]).includes(temp)], `the left temp is replaced and gone (${run.stderr.trim()})`).toEqual([0, 'owner bytes\n', true, 2, false]);
  });
});
