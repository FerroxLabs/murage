// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import childProcess, { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { mock, test } from 'node:test';
import { parse } from 'yaml';
import { safeWipeSync } from '../server/testing/safe-wipe.mjs';
import { assertChecked, budgets, checkPeak, effectiveCap, heapCap, root, runProgram } from './typecheck-budget.mjs';
import { inventory, programsIn, validateAllocation } from './typecheck-inventory.mjs';

test('all measured compiler peaks and workflow allocations have headroom', () => {
  validateAllocation();
  for (const entry of Object.values(budgets.programs)) if (entry.recordedPeakMiB !== null) checkPeak(entry.recordedPeakMiB, entry.capMiB);
});

test('memory growth and lowered workflow caps fail closed', () => {
  assert.throws(() => checkPeak(2868, 4096), /exceeds/);
  checkPeak(2867, 4096);
  assert.throws(() => checkPeak(NaN, 4096), /exceeds/);
  const row = inventory().find(row => row.program === 'server');
  assert.ok(row, 'full server check is wired');
  assert.throws(() => validateAllocation([{ ...row, configuredCapMiB: 6144 }]), /requires/);
  assert.equal(heapCap('--max-old-space-size=4096'), 4096);
});

test('1.0.20: large release runners declare the ubuntu compiler cap; the 70% rule holds against it', () => {
  const entry = budgets.programs['server-build'];
  // The rehearsal peak on macos-15-xlarge failed the recorded cap and passes the declared one.
  assert.throws(() => checkPeak(3022.7, entry.capMiB), /exceeds/);
  const cap = effectiveCap(entry, { MURAGE_TYPECHECK_CAP_MIB: '8192', NODE_OPTIONS: '--max-old-space-size=8192' });
  assert.equal(cap, 8192);
  checkPeak(3022.7, cap);
  assert.throws(() => checkPeak(5735, cap), /exceeds/);
  assert.equal(effectiveCap(entry, {}), entry.capMiB);
  assert.throws(() => effectiveCap(entry, { MURAGE_TYPECHECK_CAP_MIB: '4096', NODE_OPTIONS: '--max-old-space-size=8192' }), /below the recorded/);
  assert.throws(() => effectiveCap(entry, { MURAGE_TYPECHECK_CAP_MIB: '8192', NODE_OPTIONS: '--max-old-space-size=4300' }), /needs NODE_OPTIONS/);
  assert.throws(() => effectiveCap(entry, { MURAGE_TYPECHECK_CAP_MIB: '8192' }), /needs NODE_OPTIONS/);
  const rows = inventory().filter(row => row.program === 'server-build');
  for (const [file, job] of [['release.yml', 'mac'], ['release.yml', 'windows'], ['release.yml', 'linux'], ['ci.yml', 'package-linux']]) {
    const row = rows.find(row => row.file.endsWith(file) && row.job === job);
    assert.ok(row, `${file}:${job} runs server-build`);
    assert.equal(row.declaredCapMiB, 8192, `${file}:${job}`);
    assert.equal(row.configuredCapMiB, 8192, `${file}:${job}`);
  }
  const mac = rows.find(row => row.file.endsWith('release.yml') && row.job === 'mac');
  assert.equal(mac.ramMiB, 14 * 1024);
  // A declared cap on a 7 GB macOS runner, or without the heap to back it, fails the static check.
  assert.throws(() => validateAllocation([{ ...mac, ramMiB: 7 * 1024 }]), /60% of runner RAM/);
  assert.throws(() => validateAllocation([{ ...mac, configuredCapMiB: 4300 }]), /requires 8192/);
  assert.throws(() => validateAllocation([{ ...mac, configuredCapMiB: null }]), /without a NODE_OPTIONS/);
  assert.throws(() => validateAllocation([{ ...mac, declaredCapMiB: 4096 }]), /below the recorded/);
});

test('package indirection inventories all production compilers', () => {
  assert.deepEqual(new Set(programsIn('pnpm package:linux:offline').map(row => row.program)), new Set(['frontend-build', 'server-build', 'server-emit', 'companion-build']));
  assert.ok(programsIn('pnpm exec tsc -p tsconfig.server.json').some(row => !row.managed && row.program === 'tsconfig.server.json'));
});

test('PR quality and release gate run the same complete check on Linux', () => {
  const load = file => parse(readFileSync(`${root}/.github/workflows/${file}`, 'utf8'));
  const ci = load('ci.yml');
  const release = load('release.yml');
  assert.ok('pull_request' in ci.on);
  const quality = ci.jobs.quality.steps.find(step => step.run === 'pnpm typecheck');
  const gate = release.jobs['ci-gate'].steps.find(step => step.run === 'pnpm typecheck');
  assert.equal(quality.if, undefined);
  assert.equal(quality['continue-on-error'], undefined);
  assert.match(quality.env.MURAGE_TYPECHECK_MODE, /matrix.os == 'ubuntu-24.04' && 'full'/);
  assert.equal(gate.env.MURAGE_TYPECHECK_MODE, 'full');
  assert.equal(gate.if, undefined);
  assert.equal(gate['continue-on-error'], undefined);
  assert.equal(release.jobs['ci-gate']['runs-on'], 'ubuntu-24.04');
  assert.ok(ci.jobs.required.needs.includes('quality'));
  assert.ok(release.jobs.stage.needs.includes('ci-gate'));
  const scripts = JSON.parse(readFileSync(`${root}/package.json`, 'utf8')).scripts;
  assert.equal(scripts.typecheck, 'node scripts/typecheck-budget.mjs full');
  assert.match(scripts.build, /^node scripts\/typecheck-budget.mjs production && vite build$/);
});

test('emission can only follow real checks over the same production configuration', () => {
  assert.equal(budgets.programs['server-build'].typecheckOnly, true);
  assert.equal(budgets.programs['server-build'].emitProgram, 'server-emit');
  assert.equal(budgets.programs['server-emit'].config, budgets.programs['server-build'].config);
  assert.deepEqual(Object.entries(budgets.programs).filter(([, entry]) => entry.noCheck).map(([name]) => name), ['server-emit']);
  assert.ok(!budgets.groups.full.includes('server-emit'));
});

test('release inventory requires every native wipe matrix member', async () => {
  const { FULL_RUN_JOBS, REQUIRED_JOB, judgeRun } = await import('./release-ci-gate.mjs');
  const matrix = 'wipe proof (${{ matrix.os }})';
  const jobs = FULL_RUN_JOBS.filter(name => name !== matrix).map(name => ({ name, conclusion: 'success' }));
  jobs.push({ name: REQUIRED_JOB, conclusion: 'success' });
  const members = ['macos-latest', 'ubuntu-24.04', 'windows-latest'].map(os => ({ name: `wipe proof (${os})`, conclusion: 'success' }));
  assert.equal(judgeRun([...jobs, ...members]).proof, 'full');
  for (const member of members) {
    assert.equal(judgeRun([...jobs, ...members.filter(job => job !== member)]).proof, 'incomplete');
    for (const conclusion of ['failure', 'cancelled', 'skipped', null]) {
      assert.equal(judgeRun([...jobs, ...members.filter(job => job !== member), { ...member, conclusion }]).proof, 'incomplete');
    }
  }
});

test('1.0.27: every part of server-build stays at or below 2,600 MiB', () => {
  const entry = budgets.programs['server-build'];
  assert.ok(entry.recordedPeakMiB <= 2600, `recorded ${entry.recordedPeakMiB} MiB`);
  assert.equal(entry.capMiB, 4300);
  assert.equal(budgets.maxFraction, 0.7);
});

test('1.0.27: the parts of one program check every file once and report every type error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'murage-parts-'));
  try {
    const names = Array.from({ length: 12 }, (_, index) => `m${index}.ts`);
    names.forEach((name, index) => writeFileSync(join(dir, name), `export const v${index}: string = ${index};\n`));
    writeFileSync(join(dir, 'main.ts'), names.map((_, index) => `export * from './m${index}.js';`).join('\n') + '\nexport const main: string = 1;\n');
    const config = join(dir, 'tsconfig.json');
    writeFileSync(config, JSON.stringify({ compilerOptions: { strict: true, module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES2023', types: [] }, files: ['main.ts'] }));
    const typescript = createRequire(import.meta.url).resolve('typescript');
    const run = part => spawnSync(process.execPath, [join(root, 'scripts/typecheck-part.mjs'), typescript, config, dir, String(part), '3'], { cwd: dir, encoding: 'utf8' });
    const checked = [];
    const errors = [];
    for (const part of [0, 1, 2]) {
      const result = run(part);
      const files = result.stdout.split('\n').filter(line => /\.ts$/.test(line));
      const own = files.filter(file => !file.endsWith('.d.ts')).map(file => basename(file)).sort();
      const red = [...result.stdout.matchAll(/^(\S+\.ts)\(\d+,\d+\): error TS2322/gm)].map(match => basename(match[1])).sort();
      assert.ok(own.length > 0, `part ${part} has files`);
      assert.deepEqual(red, own);
      assert.equal(result.status, 2);
      checked.push(...files);
      errors.push(...red);
    }
    assert.equal(new Set(checked).size, checked.length);
    assert.deepEqual(errors.sort(), [...names, 'main.ts'].sort());
    // An error tsc reports before type checking is reported by every part.
    writeFileSync(join(dir, 'm0.ts'), 'export const = 1;\n');
    for (const part of [0, 1, 2]) {
      const result = run(part);
      assert.equal(result.status, 2);
      assert.match(result.stdout, /m0\.ts\(1,14\): error TS1/);
    }
  } finally { safeWipeSync(dir); }
});

test('1.0.27: a file that no part checked fails the build', () => {
  assertChecked('p', new Set(['/a.ts', '/b.ts']), new Set(['/a.ts', '/b.ts', '/c.ts']));
  assert.throws(() => assertChecked('p', new Set(['/a.ts', '/b.ts']), new Set(['/a.ts'])), /1 files were not type-checked, first \/b\.ts/);
});

// Exercise the real budget entries with a missing file in the compiler output.
for (const name of ['server-build', 'frontend', 'frontend-build']) {
  test(`${name} itself is red when its parts leave a file unchecked`, async t => {
    const graph = ['/graph/a.ts', '/graph/b.ts'];
    let skipped;
    mock.method(childProcess, 'spawnSync', (_node, args) => ({
      status: 0, signal: null, stderr: '',
      stdout: [...(args.includes('--listFilesOnly') ? graph : graph.filter(file => file !== skipped)), 'TYPECHECK_RESOURCE ' + JSON.stringify({ peakMiB: 1, finalHeapMiB: 1 })].join('\n'),
    }));
    syncBuiltinESMExports();
    t.after(() => { mock.restoreAll(); syncBuiltinESMExports(); });
    assert.deepEqual([...await runProgram(name, { noEmit: true })], graph);
    skipped = '/graph/b.ts';
    await assert.rejects(runProgram(name, { noEmit: true }), { message: `${name}: 1 files were not type-checked, first /graph/b.ts` });
  });
}

test('a fractional part count cannot silently leave files unchecked', async t => {
  const entry = budgets.programs['frontend-build'];
  const original = entry.entryParts;
  t.after(() => { entry.entryParts = original; });
  entry.entryParts = 2.5;
  await assert.rejects(runProgram('frontend-build', { noEmit: true }), /invalid entryParts/);
});
