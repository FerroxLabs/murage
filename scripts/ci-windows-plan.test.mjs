// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING r215: ci.yml runs the whole Windows Vitest gate in shards balanced by measured time (ci/windows-plan.tsv).
// Twelve hash-dealt shards were cancelled at their 60-minute cap, which hides every failure in them. These tests read the
// workflow itself and select files exactly as its step does, so no Windows gate file can drop out or run twice.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { it, expect } from 'vitest';
import { select } from './ci-test-tiers.mjs';
import { VITEST_SHARDS } from './release-ci-gate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLAN = join(ROOT, 'ci/windows-plan.tsv');
const SKIPS = ['server/installation-windows-backup-roundtrip.test.ts', 'server/cloud-home/placeholder-launcher-root.test.ts'];
const TARGET_S = 45 * 60; // r215: every shard under 45 minutes, setup included; the job cap itself stays 60
const SETUP_S = 490; // hosted windows-latest, job start to Vitest RUN: slowest of 24 shards (CI 51335728039)
const PER_FILE_S = 2.6; // wall time a file costs beyond its own row, mean over the same 24 shards
const SHARD_1_EXTRA_S = 900; // shard 1 also runs the files with their own Vitest config and the standard-user backup round trip
// Keep this crash test alone until it can share a shard within the time budget.
const SOLO = 'server/crash-interrupted-input-privacy.test.ts';

const ci = parse(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8'));
const { vitest } = ci.jobs;
const step = vitest.steps.find(s => s.name === 'Run Vitest shard');
/** What a GitHub expression `a && x || b && y || z` over matrix.os gives on windows-latest. */
const onWindows = expression => /matrix\.os == 'windows-latest' && '?([\w-]+)'?/.exec(expression)?.[1];

function windowsShards() {
  const listed = JSON.parse(vitest.strategy.matrix.vitest_shard.match(/\|\| '(\[[^']+\])'/)[1]);
  const excluded = vitest.strategy.matrix.exclude.filter(row => row.os === 'windows-latest').map(row => row.vitest_shard);
  const shards = listed.filter(shard => !excluded.includes(shard)).sort((a, b) => a - b);
  const count = Number(onWindows(step.env.SHARD));
  expect(Number(onWindows(vitest.name)), 'job name and SHARD agree on the Windows shard count').toBe(count);
  expect(shards).toEqual(Array.from({ length: count }, (_, i) => i + 1));
  const plan = step.run.includes('--plan "$PLAN" --shard "$SHARD"') ? onWindows(step.env.PLAN) : undefined; // none = dealt by hash
  return shards.map(shard => select({ tier: 'gate', os: 'windows', scope: 'per-change', plan, shard: `${shard}/${count}`, skip: SKIPS }));
}

const planRows = () => readFileSync(PLAN, 'utf8').split('\n').filter(line => line.trim() && !line.startsWith('#'))
  .map(line => { const [shard, file, seconds] = line.split('\t'); return { shard: Number(shard), file, seconds: Number(seconds) }; });

it('runs every Windows gate file exactly once over the shards ci.yml starts, and the release gate expects those shards', () => {
  const shards = windowsShards().map(shard => shard.files);
  expect(shards.every(files => files.length > 0)).toBe(true);
  expect(shards.flat().sort()).toEqual(select({ tier: 'gate', os: 'windows', skip: SKIPS }).files);
  expect(VITEST_SHARDS['windows-latest']).toBe(shards.length);
});

it('keeps every Windows shard under 45 minutes by the measured times, files added since the plan included', () => {
  const measured = existsSync(PLAN) ? planRows() : readFileSync(join(ROOT, 'ci/mac-full-plan.tsv'), 'utf8').split('\n').filter(line => line && !line.startsWith('#'))
    .map(line => ({ file: line.split('\t')[1], seconds: Number(line.split('\t')[2]) }));
  const estimate = new Map(measured.map(row => [row.file, row.seconds]));
  const long = windowsShards().map(({ files }, i) => ({ shard: i + 1, files, minutes: Math.round((SETUP_S + (i === 0 ? SHARD_1_EXTRA_S : 0) + files.reduce((sum, file) => sum + PER_FILE_S + (estimate.get(file) ?? 2), 0)) / 6) / 10 }))
    .filter(row => row.minutes * 60 >= TARGET_S);
  expect(long.map(row => row.shard), 'a file that may hang would keep shard 1 from its own extra steps').not.toContain(1);
  expect(long.filter(row => !(row.files.length === 1 && row.files[0] === SOLO)).map(({ shard, minutes }) => ({ shard, minutes }))).toEqual([]);
});

it.each([
  ['server/index-4', ['', '-authority', '-connectors', '-delegation', '-intake', '-surfaces']],
  ['server/browser-read-route-inventory', ['', '-consent', '-extension', '-fields', '-http']],
  ['server/held-back-attack-1022', ['', '-repeat', '-repeat-later', '-retract']],
  ['server/drivers/claude-bash-hook', ['', '-recovery', '-scripts', '-unknown']],
])('schedules each part of %s in a separate Windows job', (prefix, suffixes) => {
  const rows = new Map(planRows().map(({ file, shard }) => [file, shard]));
  const assigned = suffixes.map(suffix => rows.get(`${prefix}${suffix}.test.ts`));
  expect(assigned).not.toContain(undefined);
  expect(new Set(assigned).size).toBe(suffixes.length);
});

it('keeps every Windows shard below the command line Windows can start', () => {
  // CreateProcess refuses 32,767 characters: a shard of 1,088 short files died as "Argument list too long" with no test run (CI 51342890578).
  const long = windowsShards().map(({ files, collateral }, i) => ({ shard: i + 1, characters: [...files, ...collateral.flatMap(file => ['--exclude', file])].reduce((sum, arg) => sum + arg.length + 3, 0) }))
    .filter(row => row.characters > 28_000);
  expect(long).toEqual([]);
});

it('runs every Ubuntu gate file exactly once over the shards ci.yml starts, each by the measured plan, and the release gate expects those shards', () => {
  const count = Number(/\|\| (\d+) \}\}$/.exec(step.env.SHARD)[1]);
  expect(Number(/\|\| (\d+)\) \}\}/.exec(vitest.name)[1]), 'job name and SHARD agree on the Ubuntu shard count').toBe(count);
  expect(/matrix\.os == 'ubuntu-24\.04' && '([\w-]+)'/.exec(step.env.PLAN)?.[1]).toBe('ubuntu');
  const excluded = vitest.strategy.matrix.exclude.filter(row => row.os === 'ubuntu-24.04').map(row => row.vitest_shard);
  const listed = JSON.parse(vitest.strategy.matrix.vitest_shard.match(/\|\| '(\[[^']+\])'/)[1]).filter(shard => !excluded.includes(shard)).sort((a, b) => a - b);
  expect(listed).toEqual(Array.from({ length: count }, (_, i) => i + 1));
  const shards = listed.map(shard => select({ tier: 'gate', os: 'linux', scope: 'per-change', plan: 'ubuntu', shard: `${shard}/${count}`, skip: SKIPS }).files);
  expect(shards.every(files => files.length > 0)).toBe(true);
  expect(shards.flat().sort()).toEqual(select({ tier: 'gate', os: 'linux', skip: SKIPS }).files);
  expect(VITEST_SHARDS['ubuntu-24.04']).toBe(count);
  const phoneFiles = ['', '-owner-routes', '-regenerate', '-resend', '-resume'].map(suffix => `server/phone-asking-device-e2e${suffix}.test.ts`);
  const phoneShards = phoneFiles.map(file => shards.findIndex(files => files.includes(file)));
  expect(phoneShards).not.toContain(-1);
  expect(new Set(phoneShards).size).toBe(phoneFiles.length);
});

it('never waits for a self-hosted Windows PC', () => {
  for (const job of [vitest, ci.jobs.quality]) expect(job['runs-on']).toBe('${{ matrix.os }}');
});
