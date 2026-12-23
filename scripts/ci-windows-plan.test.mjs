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
const SETUP_S = 600; // hosted windows-latest job start to Vitest RUN, slowest shard measured
const WALL_FACTOR = 1.1; // shard wall time over the sum of its per-file rows, slowest measured
const SOLO = ["server/fence-pending-turn-api.test.ts","server/crash-interrupted-input-privacy.test.ts"]; // single files longer than a shard may be: each has a shard of its own

const ci = parse(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8'));
const { vitest } = ci.jobs;
const step = vitest.steps.find(s => s.name === 'Run Vitest shard');
/** What a GitHub expression `a && x || b && y || z` over matrix.os gives on windows-latest. */
const onWindows = expression => /matrix\.os == 'windows-latest' && '?([\w-]+)'?/.exec(expression)?.[1];

function windowsShards() {
  const listed = JSON.parse(vitest.strategy.matrix.vitest_shard.match(/\|\| '(\[[^']+\])'/)[1]);
  const excluded = vitest.strategy.matrix.exclude.filter(row => row.os === 'windows-latest').map(row => row.vitest_shard);
  const shards = listed.filter(shard => !excluded.includes(shard));
  const count = Number(onWindows(step.env.SHARD));
  expect(Number(onWindows(vitest.name)), 'job name and SHARD agree on the Windows shard count').toBe(count);
  expect(shards).toEqual(Array.from({ length: count }, (_, i) => i + 1));
  const plan = step.run.includes('--plan "$PLAN" --shard "$SHARD"') ? onWindows(step.env.PLAN) : undefined; // none = dealt by hash
  return shards.map(shard => select({ tier: 'gate', os: 'windows', scope: 'per-change', plan, shard: `${shard}/${count}`, skip: SKIPS }).files);
}

const planRows = () => readFileSync(PLAN, 'utf8').split('\n').filter(line => line.trim() && !line.startsWith('#'))
  .map(line => { const [shard, file, seconds] = line.split('\t'); return { shard: Number(shard), file, seconds: Number(seconds) }; });

it('runs every Windows gate file exactly once over the shards ci.yml starts, and the release gate expects those shards', () => {
  const shards = windowsShards();
  expect(shards.every(files => files.length > 0)).toBe(true);
  expect(shards.flat().sort()).toEqual(select({ tier: 'gate', os: 'windows', skip: SKIPS }).files);
  expect(VITEST_SHARDS['windows-latest']).toBe(shards.length);
});

it('keeps every Windows shard under 45 minutes by the measured times, files added since the plan included', () => {
  const measured = existsSync(PLAN) ? planRows() : readFileSync(join(ROOT, 'ci/mac-full-plan.tsv'), 'utf8').split('\n').filter(line => line && !line.startsWith('#'))
    .map(line => ({ file: line.split('\t')[1], seconds: Number(line.split('\t')[2]) }));
  const estimate = new Map(measured.map(row => [row.file, row.seconds]));
  const long = windowsShards().map((files, i) => ({ shard: i + 1, files, minutes: Math.round((SETUP_S + WALL_FACTOR * files.reduce((sum, file) => sum + (estimate.get(file) ?? 2), 0)) / 60) }))
    .filter(row => row.minutes * 60 >= TARGET_S);
  expect(long.filter(row => !(row.files.length === 1 && SOLO.includes(row.files[0]))).map(({ shard, minutes }) => ({ shard, minutes }))).toEqual([]);
});

it('never waits for a self-hosted Windows PC', () => {
  for (const job of [vitest, ci.jobs.quality]) expect(job['runs-on']).toBe('${{ matrix.os }}');
});
