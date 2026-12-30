import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTempDirSync } from '../server/testing/cleanup.ts';
import { trustReleaseGate } from './fuigo-trust-release.mjs';
import { trustReleaseFixture } from './fuigo-trust-evidence-v3.fixture.mjs';
import { TRUST_V3_CASES } from './fuigo-trust-evidence-v3.mjs';
import { assembleTrust, checkTrustBound, trustCaptureStatus, trustInstallers } from './fuigo-trust-capture.mjs';

const TARGETS = ['darwin-arm64', 'linux-x64', 'win32-x64'];
// The installers carry the release version the packets were captured for (the fixture release).
const VERSION = trustReleaseFixture(TARGETS).expected.packageVersion;
const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) removeTempDirSync(dir); });
const digest = text => createHash('sha256').update(text).digest('hex');
const sumsFor = (names = trustInstallers(VERSION)) =>
  `${[...names, 'SHA256SUMS-ubuntu-x64.txt', `Murage-${VERSION}-x64.dmg`].map(name => `${digest(name)}  ${name}`).join('\n')}\n`;

/** One raw capture host output per target (<target>.json + <target>/), as the capture driver leaves it. */
const stage = (f = trustReleaseFixture(TARGETS), sums = sumsFor()) => {
  const dir = mkdtempSync(join(tmpdir(), 'trust-capture-')); dirs.push(dir);
  const raw = join(dir, 'raw'); mkdirSync(raw);
  for (const { name, row, folder } of f.files) {
    writeFileSync(join(raw, name), JSON.stringify(row));
    const osDir = join(raw, name.slice(0, -5)); mkdirSync(osDir);
    for (const [file, bytes] of folder) writeFileSync(join(osDir, file), bytes);
  }
  const expectedFile = join(dir, 'expected.json'), sumsFile = join(dir, 'SHA256SUMS');
  writeFileSync(expectedFile, JSON.stringify(f.expected)); writeFileSync(sumsFile, sums);
  return { f, raw, expectedFile, sumsFile, outDir: join(dir, 'stage', 'trust'), version: VERSION,
    binding: { ...f.receipt, schema: 2, real_turns: 'owed' }, args: { rawDir: raw, expectedFile, sumsFile, version: VERSION, outDir: join(dir, 'stage', 'trust'), binding: { ...f.receipt, schema: 2, real_turns: 'owed' } } };
};
const editRow = (s, target, change) => {
  const file = join(s.raw, `${target}.json`), row = JSON.parse(readFileSync(file, 'utf8'));
  change(row); writeFileSync(file, JSON.stringify(row));
};

describe('W-CAP1 capture runner stages a packet the release gate and the stage kit accept', () => {
  it('assembles every selected target x 29 cases into expected/receipt/captures/BOUND', () => {
    const s = stage();
    const result = assembleTrust(s.args);
    expect(['expected.json', 'receipt.json', 'BOUND', 'captures'].filter(name => !existsSync(join(s.outDir, name))), 'staged files').toEqual([]);
    expect(result.targets.sort()).toEqual(TARGETS);
    expect(result.cases).toBe(29);
    const receipt = JSON.parse(readFileSync(join(s.outDir, 'receipt.json'), 'utf8'));
    expect(receipt.real_turns, 'receipt is rebuilt from the captures, not copied').toEqual(s.f.receipt.real_turns);
    expect(() => trustReleaseGate({ expectedFile: join(s.outDir, 'expected.json'), receiptFile: join(s.outDir, 'receipt.json'),
      capturesDir: join(s.outDir, 'captures'), expectedSha: s.f.expected.murageSha })).not.toThrow();
    expect(checkTrustBound(readFileSync(join(s.outDir, 'BOUND')), readFileSync(s.sumsFile), VERSION), 'stage kit check_trust_bound').toBe(true);
  });
  it('the CLI stages through the same path and status reports READY', () => {
    const s = stage(), cli = fileURLToPath(new URL('./fuigo-trust-capture.mjs', import.meta.url));
    const bindingFile = join(s.raw, '..', 'binding.json'); writeFileSync(bindingFile, JSON.stringify(s.binding));
    const status = spawnSync(process.execPath, [cli, 'status', '--raw', s.raw, '--expected', s.expectedFile], { encoding: 'utf8' });
    expect(status.status, status.stdout + status.stderr).toBe(0);
    expect(status.stdout.trim().split('\n').map(line => line.split('\t').slice(0, 4).join(' '))).toEqual(TARGETS.map(target => `${target} ${{ darwin: 'macos', linux: 'linux', win32: 'windows' }[target.split('-')[0]]} READY 29/29`));
    const run = spawnSync(process.execPath, [cli, 'assemble', '--raw', s.raw, '--expected', s.expectedFile, '--sums', s.sumsFile,
      '--version', VERSION, '--binding', bindingFile, '--out', s.outDir], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(s.outDir, 'BOUND'))).toBe(true);
  });
});

describe('W-CAP2 partial or unbound evidence stages nothing', () => {
  const nothing = s => { expect(existsSync(s.outDir), 'no staged trust dir').toBe(false); expect(existsSync(join(s.outDir, '..')) ? readdirSync(join(s.outDir, '..')).filter(name => name.startsWith('trust.capture-')) : [], 'no temp left').toEqual([]); };
  it('a target missing one TRUST_V3 case is refused and named', () => {
    const s = stage(); editRow(s, 'linux-x64', row => { delete row.trustV3.cases.stop; });
    expect(() => assembleTrust(s.args)).toThrow(/linux-x64: owed=stop stop: trust-v3/);
    nothing(s);
  });
  it('a selected target with no raw packet is refused', () => {
    const f = trustReleaseFixture(TARGETS), s = stage(f);
    removeTempDirSync(join(s.raw, 'win32-x64')); removeTempDirSync(join(s.raw, 'win32-x64.json'));
    expect(() => assembleTrust(s.args)).toThrow(/no whole raw packet for win32-x64/);
    nothing(s);
  });
  it('staged SHA256SUMS without a designated installer is refused', () => {
    const s = stage(undefined, sumsFor(trustInstallers(VERSION).filter(name => !name.endsWith('setup.exe'))));
    expect(() => assembleTrust(s.args)).toThrow(/setup\.exe, found 0/);
    nothing(s);
  });
  it('an existing staged trust dir is never overwritten', () => {
    const s = stage(); mkdirSync(s.outDir, { recursive: true }); writeFileSync(join(s.outDir, 'keep'), 'x');
    expect(() => assembleTrust(s.args)).toThrow(/already exists/);
    expect(readFileSync(join(s.outDir, 'keep'), 'utf8')).toBe('x');
  });
  it('installers named for another release than the packets are refused before anything is written', () => {
    const other = '1.0.24', s = stage(undefined, sumsFor(trustInstallers(other)));
    expect(s.f.expected.packageVersion, 'fixture packets are for another release').not.toBe(other);
    expect(() => assembleTrust({ ...s.args, version: other }), 'packets and installer bindings name one release').toThrow(/installers are for 1\.0\.24 but the packets are for 1\.0\.20/);
    nothing(s);
  });
  it('a receipt binding for another release is refused before anything is written', () => {
    const s = stage();
    expect(() => assembleTrust({ ...s.args, binding: { ...s.binding, murageSha: '3'.repeat(40) } })).toThrow(/not this Murage sha/);
    nothing(s);
  });
});

describe('W-CAP3 BOUND mirrors the stage kit', () => {
  it('refuses SHA256SUMS changed after binding, a swapped installer and a short list', () => {
    const s = stage(); assembleTrust(s.args);
    const bound = readFileSync(join(s.outDir, 'BOUND')), sums = readFileSync(s.sumsFile);
    expect(checkTrustBound(bound, Buffer.concat([sums, Buffer.from('x\n')]), VERSION)).toBe(false);
    const lines = bound.toString().trim().split('\n');
    expect(checkTrustBound(Buffer.from(`${lines.slice(0, 4).join('\n')}\n`), sums, VERSION)).toBe(false);
    expect(checkTrustBound(Buffer.from(`${[...lines.slice(0, 4), `${digest(`Murage-${VERSION}-x64.dmg`)}  Murage-${VERSION}-x64.dmg`].join('\n')}\n`), sums, VERSION)).toBe(false);
    expect(checkTrustBound(bound, sums, '1.0.25')).toBe(false);
    expect(checkTrustBound(Buffer.from(`${[lines[0], '', ...lines.slice(1)].join('\n')}\n`), sums, VERSION), 'a blank line is an empty kit field').toBe(false);
    expect(checkTrustBound(Buffer.from(`${[lines[0], ...lines.slice(1, 4), `${lines[4]} extra`].join('\n')}\n`), sums, VERSION), 'the kit name is the rest of the line').toBe(false);
  });
});

describe('W-CAP4 status lists exactly what each target still owes', () => {
  it('owed cases per target, and a missing target is owed whole', () => {
    const s = stage();
    editRow(s, 'darwin-arm64', row => { for (const id of ['managed-desk', 'old-version']) delete row.trustV3.cases[id]; });
    removeTempDirSync(join(s.raw, 'win32-x64')); removeTempDirSync(join(s.raw, 'win32-x64.json'));
    const rows = Object.fromEntries(trustCaptureStatus(s.raw, s.f.expected).map(row => [row.target, row]));
    expect(rows['linux-x64']).toMatchObject({ ready: true, captured: 29, owed: [], fault: null });
    expect(rows['darwin-arm64']).toMatchObject({ ready: false, captured: 27, owed: ['old-version', 'managed-desk'] });
    expect(rows['win32-x64']).toMatchObject({ ready: false, captured: 0, fault: 'no raw packet' });
    expect(rows['win32-x64'].owed).toEqual([...TRUST_V3_CASES]);
  });
});

describe('W-CAP5 staging never removes what it does not own', () => {
  it('a pre-existing sibling at the old predictable temp path survives, and two stagings use distinct temp dirs', () => {
    const s = stage(), sibling = `${s.outDir}.capture-tmp`;
    mkdirSync(sibling, { recursive: true }); writeFileSync(join(sibling, 'other-run'), 'keep');
    assembleTrust(s.args);
    assembleTrust({ ...s.args, outDir: `${s.outDir}-second` });
    expect([existsSync(join(sibling, 'other-run')) ? readFileSync(join(sibling, 'other-run'), 'utf8') : 'deleted', existsSync(join(s.outDir, 'BOUND')), existsSync(join(`${s.outDir}-second`, 'BOUND'))], 'sibling kept, both staged').toEqual(['keep', true, true]);
  });
});

describe('W-CAP6 two concurrent stagings of the same output', () => {
  it('exactly one publishes a whole dir the gate accepts; the other refuses and leaves no temp', async () => {
    const s = stage(), cli = fileURLToPath(new URL('./fuigo-trust-capture.mjs', import.meta.url));
    const bindingFile = join(s.raw, '..', 'binding.json'); writeFileSync(bindingFile, JSON.stringify(s.binding));
    const run = () => new Promise(done => {
      const child = spawn(process.execPath, [cli, 'assemble', '--raw', s.raw, '--expected', s.expectedFile, '--sums', s.sumsFile, '--version', VERSION, '--binding', bindingFile, '--out', s.outDir]);
      child.on('close', code => done(code));
    });
    const codes = await Promise.all([run(), run()]);
    const temps = readdirSync(join(s.outDir, '..')).filter(name => name.startsWith('trust.capture-'));
    expect([codes.sort(), temps], 'one publishes, one refuses, no temp left').toEqual([[0, 1], []]);
    expect(() => trustReleaseGate({ expectedFile: join(s.outDir, 'expected.json'), receiptFile: join(s.outDir, 'receipt.json'),
      capturesDir: join(s.outDir, 'captures'), expectedSha: s.f.expected.murageSha })).not.toThrow();
    expect(checkTrustBound(readFileSync(join(s.outDir, 'BOUND')), readFileSync(s.sumsFile), VERSION)).toBe(true);
  }, 30000);
});

describe('W-CAP7 a staging that loses the publish rename removes its own temp', () => {
  it('another run publishing the output between the guard and the rename: refused, the winner kept, no temp left', () => {
    const s = stage(), rename = fs.renameSync;
    fs.renameSync = (from, to) => { mkdirSync(to, { recursive: true }); writeFileSync(join(to, 'winner'), 'w'); return rename(from, to); };
    syncBuiltinESMExports();
    try { expect(() => assembleTrust(s.args)).toThrow(/ENOTEMPTY|EEXIST|EPERM/); } finally { fs.renameSync = rename; syncBuiltinESMExports(); }
    const temps = readdirSync(join(s.outDir, '..')).filter(name => name.startsWith('trust.capture-'));
    expect([readdirSync(s.outDir), temps], 'winner untouched, loser temp removed').toEqual([['winner'], []]);
  });
});

// DESIGN-TRUSTEMIT-OPEN2-1026 W1-W7: a packet changed after its seal is refused by the release gate (assembleTrust re-reads the staged
// copy through trustReleaseGate). The runbook's own seal command seals; MAIN pins each digest into the expected release.
describe('W-SEAL a capture changed after the run ended is refused', () => {
  const cli = fileURLToPath(new URL('./fuigo-trust-capture.mjs', import.meta.url));
  const T = 'linux-x64';
  let runs = 0;
  const gate = s => assembleTrust({ ...s.args, outDir: `${s.outDir}-${++runs}` });
  const rowOf = (s, target = T) => JSON.parse(readFileSync(join(s.raw, `${target}.json`), 'utf8'));
  /** The capture host changes one raw file and keeps the row's own file table consistent (it can write both). */
  const editRaw = (s, name, change, target = T) => {
    const file = join(s.raw, target, name), bytes = Buffer.from(change(existsSync(file) ? readFileSync(file, 'utf8') : ''));
    writeFileSync(file, bytes);
    editRow(s, target, row => { row.sha256[name] = digest(bytes); });
  };
  const sealAll = s => Object.fromEntries(TARGETS.map(target => [target,
    spawnSync(process.execPath, [cli, 'seal', '--raw', s.raw, '--target', target], { encoding: 'utf8' }).stdout.trim()]));
  const pin = (s, seals) => {
    const expected = JSON.parse(readFileSync(s.expectedFile, 'utf8'));
    for (const target of TARGETS) { if (seals[target] === undefined) delete expected.targets[target].captureSeal; else expected.targets[target].captureSeal = seals[target]; }
    writeFileSync(s.expectedFile, JSON.stringify(expected));
  };
  /** An honest raw packet with no fixture seal: prepared, then sealed by the CLI after the capture ended, and pinned. */
  const sealed = (prepare = () => {}, seal = true) => {
    const s = stage();
    for (const target of TARGETS) fs.rmSync(join(s.raw, target, 'SEAL'), { force: true });
    editRaw(s, 'host-notes', () => 'capture host notes'); editRow(s, T, row => { row.files.other.push('host-notes'); });
    prepare(s);
    if (seal) pin(s, sealAll(s));
    return s;
  };
  const capture = s => rowOf(s).trustV3.cases['picked-primary'].processes[0].capture;
  /** The real capture of the picked-primary command recorded a refused request (registered, then decided refuse) inside its window. */
  const refused = s => editRaw(s, capture(s), text => {
    const lines = text.split('\n'), first = JSON.parse(lines[0]);
    lines.splice(1, 0, JSON.stringify({ at: first.at, kind: 'registered', requestKey: 'fixture-request', threadId: first.threadId }),
      JSON.stringify({ at: first.at, kind: 'decided', requestKey: 'fixture-request', decision: 'refuse' }));
    return lines.join('\n');
  });
  const truthful = s => expect(() => gate(s), 'the sealed packet tells the truth: its refusal is counted').toThrow(/ordinary No limits command gained a card or refusal/);

  it('W1 one decided line deleted from the sealed Murage capture', () => {
    const s = sealed(refused); truthful(s);
    editRaw(s, capture(s), text => text.split('\n').filter(line => !line.includes('"decided"')).join('\n'));
    expect(() => gate(s)).toThrow(/clause:capture-seal: the capture files or the row differ from SEAL/);
  });
  it('W2 the capture window ids rewritten and the observation edited to match: the refused request falls outside the window', () => {
    const s = sealed(refused); truthful(s);
    const p = rowOf(s).trustV3.cases['picked-primary'].processes[0], ids = { threadId: 'thread-relabelled', turnId: 'turn-relabelled' };
    editRaw(s, p.capture, text => text.split('\n').map(line => { const l = JSON.parse(line); return JSON.stringify(['process', 'turn-end'].includes(l.kind) ? { ...l, ...ids } : l); }).join('\n'));
    for (const name of [p.observation, p.authority]) editRaw(s, name, text => JSON.stringify({ ...JSON.parse(text), ...ids }));
    editRaw(s, p.modelInputs, text => JSON.stringify({ ...JSON.parse(text), turnId: ids.turnId }));
    expect(() => gate(s)).toThrow(/clause:capture-seal: the capture files or the row differ from SEAL/);
  });
  it.each([
    ['an extra file added', s => { editRaw(s, 'late-file', () => 'added after the seal'); editRow(s, T, row => { row.files.other.push('late-file'); }); }],
    ['a listed file removed', s => { fs.rmSync(join(s.raw, T, 'host-notes')); editRow(s, T, row => { row.files.other = row.files.other.filter(name => name !== 'host-notes'); delete row.sha256['host-notes']; }); }],
  ])('W3 %s after the seal', (_name, change) => {
    const s = sealed(); expect(() => gate(s), 'the honest sealed packet').not.toThrow();
    change(s);
    expect(() => gate(s)).toThrow(/clause:capture-seal: the capture files or the row differ from SEAL/);
  });
  it('W3 status: an unlisted extra file after the seal makes the target not READY (assemble :90 and the status command read it)', () => {
    const s = sealed(), status = () => trustCaptureStatus(s.raw, JSON.parse(readFileSync(s.expectedFile, 'utf8'))).find(row => row.target === T);
    expect(status().ready, 'the honest sealed packet is READY').toBe(true);
    writeFileSync(join(s.raw, T, 'late-file'), 'added after the seal');
    expect(status().fault ?? 'READY').toMatch(/clause:capture-seal: the capture files or the row differ from SEAL/);
  });
  it('W4 a capture edit resealed on the host, but the expected release keeps the posted seal', () => {
    const s = sealed(refused); truthful(s);
    editRaw(s, capture(s), text => text.split('\n').filter(line => !line.includes('"decided"')).join('\n'));
    sealAll(s); // a consistent new SEAL in the folder; MAIN never copies a digest from the folder
    expect(() => gate(s)).toThrow(/clause:capture-seal: SEAL is not the expected capture seal/);
  });
  it('W5 the row edited after the seal: two cases pointed at each other\'s capture files in <target>.json', () => {
    const s = sealed(); expect(() => gate(s), 'the honest sealed packet').not.toThrow();
    editRow(s, T, row => { const [a, b] = [row.trustV3.cases.prewarm.processes[0], row.trustV3.cases['wipe-control'].processes[0]]; [a.capture, b.capture] = [b.capture, a.capture]; });
    expect(() => gate(s)).toThrow(/clause:capture-seal: the capture files or the row differ from SEAL/);
  });
  it('W6 the real tap closes, then Murage appends its exit line: sealed before that line is refused, sealed after it quits is accepted', async () => {
    const s = sealed(() => {}, false), tapDir = join(s.raw, '..', 'tap'), agent = join(s.raw, '..', 'agent.mjs');
    mkdirSync(tapDir);
    writeFileSync(agent, `#!${process.execPath}\nif (process.argv.includes('--version')) { process.stdout.write('fuigo 1.0.48\\n'); process.exit(0); }\nprocess.stdin.resume(); process.stdin.on('end', () => process.exit(0));\n`, { mode: 0o755 });
    const closed = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./fuigo-trust-tap.mjs', import.meta.url)), agent, 'agent', 'stdio'],
        { env: { ...process.env, MURAGE_TRUST_TAP_REAL: process.execPath, MURAGE_TRUST_TAP_DIR: tapDir }, stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', reject); child.on('close', resolve); child.stdin.end();
    });
    const tapped = readdirSync(tapDir);
    expect(closed === 0 && tapped.length > 0, 'the real tap closed and wrote its capture').toBe(true);
    for (const name of tapped) { editRaw(s, name, () => readFileSync(join(tapDir, name), 'utf8')); editRow(s, T, row => { row.files.other.push(name); }); }
    pin(s, sealAll(s)); // sealed once every tap has exited, but before Murage quit
    editRaw(s, capture(s), text => `${text}\n${JSON.stringify({ at: JSON.parse(text.split('\n').at(-1)).at, kind: 'exit' })}`);
    expect(() => gate(s), 'sealed before Murage quit: refused, seal again').toThrow(/clause:capture-seal/);
    pin(s, sealAll(s));
    expect(gate(s).targets.sort()).toEqual(TARGETS);
  });
  it('W7 an expected release without the target capture seal is refused', () => {
    const s = sealed(); expect(() => gate(s), 'the honest sealed packet').not.toThrow();
    pin(s, { ...sealAll(s), [T]: undefined });
    expect(() => gate(s)).toThrow(/clause:capture-seal: the expected release has no capture seal for the target/);
  });
  /** The staged copy changed after assemble: only the release gate (release.yml runs this CLI) reads it, never the status check. */
  it.each([
    ['a capture file edited', st => editRaw(st, 'host-notes', () => 'edited after staging')],
    ['an extra listed file added', st => { editRaw(st, 'late-file', () => 'added after staging'); editRow(st, T, row => { row.files.other.push('late-file'); }); }],
    ['two cases pointed at each other\'s capture files', st => editRow(st, T, row => { const [a, b] = [row.trustV3.cases.prewarm.processes[0], row.trustV3.cases['wipe-control'].processes[0]]; [a.capture, b.capture] = [b.capture, a.capture]; })],
  ])('W8 release gate: %s in the staged captures after assemble', (_name, change) => {
    const s = sealed(), out = gate(s).outDir, release = fileURLToPath(new URL('./fuigo-trust-release.mjs', import.meta.url));
    const run = () => spawnSync(process.execPath, [release], { encoding: 'utf8', env: { ...process.env, MURAGE_TRUST_EXPECTED_RELEASE: join(out, 'expected.json'),
      MURAGE_TRUST_RECEIPT: join(out, 'receipt.json'), MURAGE_TRUST_CAPTURES: join(out, 'captures'), SHA: s.f.expected.murageSha } });
    expect(run().status, 'the release gate accepts the honest staged packet').toBe(0);
    change({ raw: join(out, 'captures') });
    const after = run();
    expect(`exit=${after.status} ${after.stderr}`).toMatch(/exit=1 [^]*clause:capture-seal: the capture files or the row differ from SEAL/);
  });
  it('W9 seal never writes through a SEAL symlink: the file it points at is left as it was', () => {
    const s = sealed(() => {}, false), victim = join(s.raw, '..', 'outside');
    writeFileSync(victim, 'outside the packet');
    fs.symlinkSync(victim, join(s.raw, T, 'SEAL'));
    const run = spawnSync(process.execPath, [cli, 'seal', '--raw', s.raw, '--target', T], { encoding: 'utf8' });
    expect(`${readFileSync(victim, 'utf8')} exit=${run.status} ${run.stderr}`).toMatch(/^outside the packet exit=1 [^]*clause:capture-seal/);
  });
  it('W10 seal never rewrites a SEAL hard-linked to a file outside the packet: SEAL is replaced, the outside file is left as it was', () => {
    const s = sealed(() => {}, false), victim = join(s.raw, '..', 'outside');
    writeFileSync(victim, 'outside the packet');
    fs.linkSync(victim, join(s.raw, T, 'SEAL'));
    const run = spawnSync(process.execPath, [cli, 'seal', '--raw', s.raw, '--target', T], { encoding: 'utf8' });
    expect(`${readFileSync(victim, 'utf8')} exit=${run.status} ${run.stderr}`).toBe('outside the packet exit=0 ');
    expect(digest(readFileSync(join(s.raw, T, 'SEAL'))), 'the new SEAL is the digest printed').toBe(run.stdout.trim());
  });
  it('W11 seal refuses a target folder that is a link to a folder outside the packet, and writes nothing there', () => {
    const s = sealed(() => {}, false), outside = join(s.raw, '..', 'outside-folder');
    fs.renameSync(join(s.raw, T), outside);
    fs.symlinkSync(outside, join(s.raw, T));
    const run = spawnSync(process.execPath, [cli, 'seal', '--raw', s.raw, '--target', T], { encoding: 'utf8' });
    expect(`SEAL outside=${existsSync(join(outside, 'SEAL'))} exit=${run.status} ${run.stderr.trim()}`).toBe(`SEAL outside=false exit=1 trust-capture: ${T}/ is not a real folder`);
  });
});
