// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING r202 (Sean: "Full Mac run on final only"). Per-change CI runs on macOS only the Mac-specific GATE files
// (ci/mac-tests.txt, chosen by rule), in shards that fit the 45-minute cap; ubuntu and Windows keep the full gate. The
// full Mac Vitest gate runs in the manual mac-full workflow, 73 duration-balanced shards from ci/mac-full-plan.tsv. These tests
// read the workflows themselves and select files exactly as their steps do, so no Mac gate file can drop out of both.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { it, expect } from 'vitest';
import { check, configOwnedFiles, expandNodeTests, nodeGateFiles, nodeTestFiles, readLists, select } from './ci-test-tiers.mjs';
import { VITEST_SHARDS } from './release-ci-gate.mjs';
import { removeTempDirSync } from '../server/testing/cleanup.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SKIPS = ['server/installation-windows-backup-roundtrip.test.ts', 'server/cloud-home/placeholder-launcher-root.test.ts'];
const CAP_S = 45 * 60;
const MAC_SETUP_S = 540; // hosted macOS job start to Vitest RUN: 501 to 547 s in the full Mac run 51729674664
const WALL_FACTOR = 1.10; // shard wall time over the sum of its per-file rows (same job)

// The rule, written out here on its own so a change to the selector cannot also change what it is held to.
const DARWIN_CHECK = /(?:process\.platform|\bplatform\(\))\s*[!=]==?\s*["']darwin["']|["']darwin["']\s*[!=]==?\s*(?:process\.platform|\bplatform\(\))/;
const macRule = file => file.startsWith('electron/') || /(^|[/_.-])(darwin|macos|mac)([/_.-]|$)/.test(file)
  || DARWIN_CHECK.test(readFileSync(join(ROOT, file), 'utf8'));

const workflow = name => parse(readFileSync(join(ROOT, '.github/workflows', name), 'utf8'));

/** The options a `node scripts/ci-test-tiers.mjs list ...` line in a step passes, with the step's shell variables filled in. */
function listOptions(run, vars) {
  const line = run.replace(/\\\n\s*/g, ' ').split('\n').find(text => text.includes('scripts/ci-test-tiers.mjs list'));
  expect(line, 'the step selects its files with ci-test-tiers.mjs list').toBeTruthy();
  const tokens = line.slice(line.indexOf(' list ') + 6).split(/\s+/).filter(Boolean);
  const options = { skip: [] };
  for (let i = 0; i < tokens.length; i++) {
    const key = tokens[i];
    if (!key.startsWith('--')) break;
    let value = tokens[++i].replace(/^"|"$/g, '').replace(/\$\{?(\w+)\}?/g, (_, name) => vars[name] ?? '');
    if (key === '--skip') options.skip.push(value);
    else options[key.slice(2)] = value;
  }
  return options;
}

/** `a && 1 || b && 2 || 3`, the shard-count expressions ci.yml uses, for one OS. */
function countFor(expression, os) {
  const pairs = [...expression.matchAll(/matrix\.os == '([^']+)' && (\d+)/g)];
  const hit = pairs.find(([, name]) => name === os);
  return Number(hit ? hit[2] : [...expression.matchAll(/\|\|\s*(\d+)/g)].at(-1)[1]);
}

/** The files the own-config step selects: its list line, once per config its loop names. */
function ownConfigFiles(run, os) {
  const configs = run.match(/for config in ([^;]+);/)[1].trim().split(/\s+/);
  return [...new Set(configs.flatMap(config => select(listOptions(run, { os, config })).files))].sort();
}
const OWN_CONFIG_STEP = 'Run the GATE files that have their own Vitest config';

function perChangeMacShards() {
  const vitest = workflow('ci.yml').jobs.vitest;
  const listed = JSON.parse(vitest.strategy.matrix.vitest_shard.match(/\|\| '(\[[^']+\])'/)[1]);
  const excluded = vitest.strategy.matrix.exclude.filter(row => row.os === 'macos-latest').map(row => row.vitest_shard);
  const shards = listed.filter(shard => !excluded.includes(shard));
  const step = vitest.steps.find(s => s.name === 'Run Vitest shard');
  const count = countFor(step.env.SHARD, 'macos-latest');
  expect(countFor(vitest.name, 'macos-latest'), 'job name and SHARD agree on the Mac shard count').toBe(count);
  expect(shards).toEqual(Array.from({ length: count }, (_, i) => i + 1));
  return shards.map(shard => select(listOptions(step.run, { os: 'mac', SHARD: `${shard}/${count}` })).files);
}

const macGate = () => select({ tier: 'gate', os: 'mac', skip: SKIPS }).files;

it('per-change CI runs exactly the Mac-specific gate files on macOS, each once (r202 a)', () => {
  const shards = perChangeMacShards();
  const expected = macGate().filter(macRule);
  expect(expected.length).toBeGreaterThan(100);
  expect(shards.flat().sort()).toEqual(expected);
  expect(new Set(shards.flat()).size).toBe(shards.flat().length);
  // The own-config files run in shard 1's second step, the Node tests of the set in steps of their own (next test).
  const own = ownConfigFiles(workflow('ci.yml').jobs.vitest.steps.find(s => s.name === OWN_CONFIG_STEP).run, 'mac');
  const node = nodeGateFiles(ROOT);
  expect(manifestRows().filter(file => !node.includes(file))).toEqual([...expected, ...own].sort());
  // Leaving a file off macOS never leaves it off per-change CI: every other Mac gate file runs on ubuntu or Windows.
  const set = new Set(manifestRows());
  const nowhere = [...readLists(ROOT).gate].filter(([file, row]) => row.oses.join() === 'mac' && !set.has(file)).map(([file]) => file);
  expect(nowhere).toEqual([]);
});

it('every Node test of the Mac-specific set runs in a macOS step of per-change CI (r202 a)', () => {
  const { quality, vitest } = workflow('ci.yml').jobs;
  const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const macShard = "${{ !cancelled() && inputs.vitest_file == '' && matrix.os == 'macos-latest' && matrix.vitest_shard == 1 }}";
  const commands = [...quality.steps, ...vitest.steps]
    .filter(step => step.run && [undefined, "runner.os == 'macOS'", macShard].includes(step.if) && !step['continue-on-error'])
    .flatMap(step => step.run.split('\n').map(line => scripts[line.match(/^pnpm ([\w:-]+)$/)?.[1]] ?? line))
    .filter(command => /^node (.*--test\b|scripts\/ci-test-tiers\.mjs run-node )/.test(command));
  const reached = commands.flatMap(command => expandNodeTests([...command.matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2]), ROOT));
  const node = nodeGateFiles(ROOT);
  const missing = manifestRows().filter(file => node.includes(file) && !reached.includes(file));
  expect(missing).toEqual([]);
});

it('every per-change macOS shard fits the 45-minute cap by the measured plan (r202 a)', () => {
  const estimate = new Map(planRows().map(row => [row.file, row.seconds]));
  const fallback = 1.1 * 1.29; // r12: median file, Linux to Mac
  for (const files of perChangeMacShards()) {
    const seconds = MAC_SETUP_S + WALL_FACTOR * files.reduce((sum, file) => sum + (estimate.get(file) ?? fallback), 0);
    expect(seconds, `a per-change Mac shard of ${files.length} files`).toBeLessThan(CAP_S * 0.8);
  }
});

it('ci/mac-tests.txt lists every Mac-specific gate file and Node test, and nothing else (r202 a manifest)', () => {
  expect(existsSync(join(ROOT, 'ci/mac-tests.txt')), 'the checked-in Mac manifest').toBe(true);
  const manifest = manifestRows();
  const { gate } = readLists(ROOT);
  const onMac = [...gate].filter(([file, row]) => row.oses.includes('mac') && existsSync(join(ROOT, file))).map(([file]) => file);
  const ruled = [...onMac, ...nodeTestFiles(ROOT).filter(file => !gate.has(file))].filter(macRule).sort();
  expect(manifest).toEqual(ruled);
});

it('the tier check refuses a Mac-specific gate file missing from ci/mac-tests.txt and a row that is not one', () => {
  const root = mkdtempSync(join(tmpdir(), 'ci-mac-split-'));
  try {
    for (const dir of ['ci', 'electron', 'shared', '.github/workflows']) mkdirSync(join(root, dir), { recursive: true });
    const write = (path, source) => writeFileSync(join(root, path), source);
    write('vite.config.ts', 'test: {include: ["electron/*.test.mjs", "shared/*.test.ts"],exclude: []}');
    write('electron/tray.test.mjs', '');
    write('shared/dock.test.ts', 'it.runIf(process.platform === "darwin")("dock", () => {});');
    write('shared/plain.test.ts', '');
    write('shared/seal.node-test.mjs', 'if (process.platform === "darwin") check();');
    write('ci/gate-tests.txt', 'electron/tray.test.mjs\tall\tfixture\nshared/dock.test.ts\tmac\tfixture\nshared/plain.test.ts\tall\tfixture\n');
    write('ci/extended-tests.txt', '');
    write('package.json', JSON.stringify({ scripts: {} }));
    write('ci/mac-tests.txt', '# Mac-specific gate files\nshared/plain.test.ts\n');
    const { problems } = check(root);
    expect(problems).toContain('ci/mac-tests.txt: electron/tray.test.mjs is a Mac-specific test file and must be listed');
    expect(problems).toContain('ci/mac-tests.txt: shared/seal.node-test.mjs is a Mac-specific test file and must be listed');
    expect(problems).toContain('ci/mac-tests.txt: shared/dock.test.ts is a Mac-specific test file and must be listed');
    expect(problems).toContain('ci/mac-tests.txt: shared/plain.test.ts is not a Mac-specific test file');
  } finally {
    removeTempDirSync(root);
  }
});

function manifestRows() {
  return readFileSync(join(ROOT, 'ci/mac-tests.txt'), 'utf8').split('\n').filter(line => line.trim() && !line.startsWith('#'));
}

function planRows() {
  expect(existsSync(join(ROOT, 'ci/mac-full-plan.tsv')), 'the checked-in N=73 plan').toBe(true);
  return readFileSync(join(ROOT, 'ci/mac-full-plan.tsv'), 'utf8').split('\n').filter(line => line.trim() && !line.startsWith('#'))
    .map(line => { const [shard, file, seconds] = line.split('\t'); return { shard: Number(shard), file, seconds: Number(seconds) }; });
}

it('the manual mac-full workflow runs every Mac gate file once over the 73 planned shards (r202 b)', () => {
  expect(existsSync(join(ROOT, '.github/workflows/mac-full.yml')), 'the mac-full workflow').toBe(true);
  const mac = workflow('mac-full.yml');
  expect(Object.keys(mac.on)).toEqual(['workflow_dispatch']);
  const job = mac.jobs.vitest;
  expect(job['timeout-minutes']).toBe(45);
  expect(job['runs-on']).toBe('macos-latest');
  expect(job.strategy['fail-fast']).toBe(false);
  const shards = job.strategy.matrix.vitest_shard.filter(shard => typeof shard === 'number');
  expect(job.strategy.matrix.vitest_shard).toEqual([...Array.from({ length: 73 }, (_, i) => i + 1), 'own-config']);
  const step = job.steps.find(s => s.name === 'Run Vitest shard');
  const selected = shards.map(shard => select(listOptions(step.run, { os: 'mac', SHARD: `${shard}/73` })).files);
  expect(selected.every(files => files.length > 0)).toBe(true);
  expect(selected.flat().sort()).toEqual(macGate());
  expect(new Set(selected.flat()).size).toBe(selected.flat().length);
  expect(new Set(planRows().map(row => row.shard))).toEqual(new Set(shards));
  // The cap stays: the tests and their tags filter are those of a ci.yml shard.
  expect(step.run).toContain("--tags-filter='!nightly && !perf-budget'");
  // The files with their own Vitest config: all of them, in a job of their own, since no planned shard has room for them.
  expect(step.if).toBe("matrix.vitest_shard != 'own-config'");
  const own = job.steps.find(s => s.name === OWN_CONFIG_STEP);
  expect(own.if).toBe("matrix.vitest_shard == 'own-config'");
  const { gate } = readLists(ROOT);
  expect(ownConfigFiles(own.run, 'mac')).toEqual([...configOwnedFiles(ROOT).keys()].filter(file => gate.get(file)?.oses.includes('mac')).sort());
});

it('every planned mac-full shard fits the 45-minute cap, files added since the plan included (r202 b)', () => {
  const estimate = new Map(planRows().map(row => [row.file, row.seconds]));
  const fallback = 1.1 * 1.29;
  for (let shard = 1; shard <= 73; shard++) {
    const { files } = select({ tier: 'gate', os: 'mac', plan: 'mac-full', shard: `${shard}/73`, skip: SKIPS });
    const seconds = MAC_SETUP_S + WALL_FACTOR * files.reduce((sum, file) => sum + (estimate.get(file) ?? fallback), 0);
    expect(seconds, `mac-full shard ${shard}`).toBeLessThan(CAP_S);
  }
});

it('ubuntu and Windows keep the full gate in per-change CI, and the release gate expects the Mac shards ci.yml runs', () => {
  const vitest = workflow('ci.yml').jobs.vitest;
  const step = vitest.steps.find(s => s.name === 'Run Vitest shard');
  const standardUser = vitest.steps.find(s => s.name === 'Round trip as a standard Windows user');
  const hookCanon = 'server/hook-canon-windows.test.ts';
  expect(standardUser.if).toBe("${{ !cancelled() && matrix.os == 'windows-latest' && matrix.vitest_shard == 1 }}");
  expect(standardUser.run).toContain('scripts\\ci-windows-standard-user.ps1');
  const launcher = readFileSync(join(ROOT, 'scripts/ci-windows-standard-user.ps1'), 'utf8');
  expect(launcher).toContain(`$hookCanon = '${hookCanon}'`);
  expect(launcher).toContain('$files += $hookCanon');
  for (const [runner, os] of [['ubuntu-24.04', 'linux'], ['windows-latest', 'windows']]) {
    const count = countFor(step.env.SHARD, runner);
    const files = Array.from({ length: count }, (_, i) => select(listOptions(step.run, { os, SHARD: `${i + 1}/${count}` })).files).flat().sort();
    expect(files).toEqual(select({ tier: 'gate', os, skip: [...SKIPS, hookCanon] }).files);
  }
  expect(VITEST_SHARDS['macos-latest']).toBe(perChangeMacShards().length);
});

// Windows runs the same script text; the stand-in programs here are shell scripts.
it.skipIf(process.platform === 'win32').each(['ci.yml', 'mac-full.yml'])('%s: a red own-config suite never hides the suites after it', name => {
  const step = Object.values(parse(readFileSync(join(ROOT, '.github/workflows', name), 'utf8')).jobs).flatMap(job => job.steps ?? [])
    .find(item => item.name === 'Run the GATE files that have their own Vitest config');
  const configs = step.run.match(/for config in ([^;]+);/)[1].trim().split(/\s+/);
  const run = red => {
    const dir = mkdtempSync(join(tmpdir(), 'own-config-'));
    try {
      const bin = join(dir, 'bin'); mkdirSync(bin);
      writeFileSync(join(bin, 'git'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      writeFileSync(join(bin, 'node'), `#!/bin/sh\nif [ "$2" = list ]; then echo some.test.ts; exit 0; fi\necho "$4" >> "$RAN"\n[ "$4" != "$RED" ]\n`, { mode: 0o755 });
      for (const config of configs) writeFileSync(join(dir, config), '');
      const done = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], { cwd: dir, encoding: 'utf8',
        env: { PATH: `${bin}:/usr/bin:/bin`, RUNNER_TEMP: dir, RUNNER_OS_NAME: 'ubuntu-latest', WAL_PROD_HEAD_DIR: join(dir, 'head'), RAN: join(dir, 'ran'), RED: red } });
      return { ran: readFileSync(join(dir, 'ran'), 'utf8').trim().split('\n'), code: done.status, text: done.stdout };
    } finally { removeTempDirSync(dir); }
  };
  expect(configs.length).toBeGreaterThan(1);
  const red = run(configs[0]);
  expect(red.ran).toEqual(configs);
  expect(red.code).toBe(1);
  expect(red.text).toContain(`red through: ${configs[0]}`);
  expect(run('none')).toMatchObject({ ran: configs, code: 0 });
});
