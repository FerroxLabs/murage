import fs, { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { tmpdir } from 'node:os';
import { it, expect, vi } from 'vitest';
import { check, checkRepository, select, expandNodeTests, nodeGateFiles, readLists, configOwnedFiles } from './ci-test-tiers.mjs';
import { removeTempDirSync } from '../server/testing/cleanup.ts';

it.each(['linux', 'mac', 'windows'])('notification HTTP answers block the %s gate', os => {
  expect(select({ tier: 'gate', os }).files).toContain('server/desktop-attention-http.test.ts');
});

it.each(['server/approve-all-thread-http.test.ts', 'server/approve-all-thread-apply-http.test.ts'])('%s blocks the Windows gate', file => {
  expect(select({ tier: 'gate', os: 'windows' }).files).toContain(file);
});

it('assigns every extended Ubuntu file once and runs the long email suite alone', () => {
  const { extended } = parse(readFileSync('.github/workflows/ci.yml', 'utf8')).jobs;
  const ids = extended.strategy.matrix.extended_shard;
  const run = extended.steps.find(step => step.name === 'Run extended shard');
  expect(run.env.SHARD).toBe('${{ matrix.extended_shard }}/' + ids.length);
  const options = { tier: 'extended', skip: ['server/cloud-home/app-health.test.ts'] };
  const shards = ids.map(id => select({ ...options, shard: `${id}/${ids.length}` }).files);
  expect(shards.flat().sort()).toEqual(select(options).files.sort());
  expect(shards.every(files => files.length > 0)).toBe(true);
  expect(shards).toContainEqual(['server/email/email-cold-1026.test.ts']);
  expect(shards.at(-1)).toEqual(['server/email/email-cold-1026.test.ts']);
  // Reserve at least 800 seconds of the 80-minute job for setup and variation.
  const seconds = new Map(readFileSync('ci/extended-seconds.tsv', 'utf8').trim().split('\n')
    .filter(line => !line.startsWith('#')).map(line => line.split('\t')).map(([file, time]) => [file, Number(time)]));
  const loads = shards.slice(0, -1).map(files => files.reduce((total, file) => total + (seconds.get(file) ?? 47.46), 0));
  expect(Math.max(...loads)).toBeLessThan(4000);
});

it('keeps the measured long Linux train suites apart while selecting every gate file once', () => {
  const options = { tier: 'gate', os: 'linux', skip: ['server/installation-windows-backup-roundtrip.test.ts', 'server/cloud-home/placeholder-launcher-root.test.ts'] };
  const shards = Array.from({ length: 30 }, (_, i) => select({ ...options, shard: `${i + 1}/30` }).files);
  const learning = 'server/memory/learning-send-boundary.test.ts';
  const crash = 'server/crash-interrupted-input-privacy.test.ts';
  expect(shards.flat().sort()).toEqual(select(options).files);
  expect.soft(shards.find(shard => shard.includes(learning))).toEqual([learning]);
  expect.soft(shards.find(shard => shard.includes(crash))).not.toContain('server/room-closing-drop.test.ts');
});

function fixture(body) {
  const root = mkdtempSync(join(tmpdir(), 'ci-node-gates-'));
  const write = (path, source) => writeFileSync(join(root, path), source);
  try {
    for (const dir of ['ci', 'electron', 'shared', 'scripts/nested', 'native/helper', 'src/e2e', 'server', 'lanes/audit', '.github/workflows']) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    write('vite.config.ts', 'test: {include: ["shared/*.test.ts"],exclude: []}');
    write('shared/example.test.ts', '');
    write('ci/gate-tests.txt', 'shared/example.test.ts\tall\tfixture\n');
    write('ci/extended-tests.txt', '');
    write('package.json', JSON.stringify({ scripts: {} }));
    write('.github/workflows/ci.yml', 'jobs: {}');
    body(root, write);
  } finally { removeTempDirSync(root); }
}

it('registered Node gates must have a blocking runner and never enter a Vitest shard', () => fixture((root, write) => {
  write('electron/startup.node-test.mjs', '');
  write('ci/gate-tests.txt', 'shared/example.test.ts\tall\tfixture\nelectron/startup.node-test.mjs\tall\tstartup\n');
  write('package.json', JSON.stringify({ scripts: { 'test:electron': 'node --test "electron/*.node-test.mjs"' } }));
  write('.github/workflows/ci.yml', 'jobs:\n  quality:\n    steps:\n      - run: pnpm test:electron\n');
  expect(check(root).problems).toEqual([]);
  expect(select({ tier: 'gate' }, root).files).toEqual(['shared/example.test.ts']);
  write('package.json', JSON.stringify({ scripts: {} }));
  // MAIN RULING INT-CONFLICT-DEFAULT c24d4d9fef 619386c4b7: retain the missing-runner failure and pin its exact orphan diagnostic.
  expect(check(root).problems).toEqual(['unwired node-test file: electron/startup.node-test.mjs (add a blocking CI/nightly Node runner)']);
}));

it('discovers unlisted Node files independently of package scripts and tiers', () => fixture((root, write) => {
  const files = ['scripts/nested/new.node-test.mjs', 'native/helper/protocol.node-test.mjs', 'src/e2e/offline.node-test.ts', 'scripts/new.node-test.cjs', 'server/new.node-test.mjs', 'lanes/audit/new.node-test.mjs'];
  for (const file of files) write(file, '');
  expect(check(root).problems).toHaveLength(files.length);
  for (const file of files) expect(check(root).problems).toContain(`unwired node-test file: ${file} (add a blocking CI/nightly Node runner)`);
}));

it('an unused script or a nonblocking step does not wire a Node test', () => fixture((root, write) => {
  write('scripts/example.node-test.mjs', '');
  write('package.json', JSON.stringify({ scripts: { 'test:scripts': 'node --test "scripts/**/*.node-test.mjs"' } }));
  expect(check(root).problems).toHaveLength(1);
  for (const workflow of [
    'jobs:\n  quality:\n    continue-on-error: true\n    steps:\n      - run: pnpm test:scripts\n',
    'jobs:\n  quality:\n    steps:\n      - run: npm run test:scripts\n        continue-on-error: true\n',
    'jobs:\n  quality:\n    steps:\n      - run: pnpm test:scripts\n        working-directory: another-package\n',
  ]) {
    write('.github/workflows/ci.yml', workflow);
    expect(check(root).problems).toHaveLength(1);
  }
  write('.github/workflows/ci.yml', 'jobs:\n  quality:\n    steps:\n      - run: npm run test:scripts\n');
  expect(check(root).problems).toEqual([]);
}));

it('glob exclusions need another runner; nightly and nested package scripts count', () => fixture((root, write) => {
  write('scripts/linux.node-test.mjs', '');
  write('scripts/mac.node-test.mjs', '');
  const args = ['--exclude', 'scripts/mac.node-test.mjs', 'scripts/**/*.node-test.mjs'];
  expect(expandNodeTests(args, root)).toEqual(['scripts/linux.node-test.mjs']);
  write('package.json', JSON.stringify({ scripts: {
    'test:scripts': 'node scripts/ci-test-tiers.mjs run-node --exclude scripts/mac.node-test.mjs "scripts/**/*.node-test.mjs"',
    'test:all': 'pnpm test:scripts && pnpm test:all',
  } }));
  write('.github/workflows/ci.yml', 'jobs:\n  quality:\n    steps:\n      - run: pnpm test:all\n');
  expect(check(root).problems).toHaveLength(1);
  expect(check(root).problems[0]).toContain('scripts/mac.node-test.mjs');
  write('.github/workflows/nightly.yml', 'jobs:\n  mac:\n    steps:\n      - run: node --test scripts/mac.node-test.mjs\n');
  expect(check(root).problems).toEqual([]);
}));

it.each([
  'pnpm test:scripts || true',
  'pnpm test:scripts; true',
  'pnpm test:scripts | cat',
  'pnpm test:scripts &',
  'set +e\npnpm test:scripts\ntrue',
])('does not count a shell command that masks failure: %s', command => fixture((root,write)=>{
  write('scripts/example.node-test.mjs','');
  write('package.json',JSON.stringify({scripts:{'test:scripts':'node --test "scripts/**/*.node-test.mjs"'}}));
  write('.github/workflows/ci.yml',`jobs:\n  quality:\n    steps:\n      - run: |\n${command.split('\n').map(line=>'          '+line).join('\n')}\n`);
  expect(check(root).problems).toHaveLength(1);
  write('.github/workflows/ci.yml','jobs:\n  quality:\n    steps:\n      - run: pnpm test:scripts\n');
  write('package.json',JSON.stringify({scripts:{'test:scripts':'node --test "scripts/**/*.node-test.mjs" || true'}}));
  expect(check(root).problems).toHaveLength(1);
}));

it.each(['false', '${{ false }}', '${{ 0 }}', '${{ null }}', "${{ '' }}"])(
  'does not count an expression-disabled step or job: %s', condition => fixture((root,write)=>{
    write('scripts/example.node-test.mjs','');
    for(const level of ['job','step']) {
      write('.github/workflows/ci.yml',`jobs:\n  quality:\n${level==='job'?`    if: ${condition}\n`:''}    steps:\n      - run: node --test scripts/example.node-test.mjs\n${level==='step'?`        if: ${condition}\n`:''}`);
      expect(check(root).problems).toHaveLength(1);
    }
  })
);

it('registered probe Node tests stay out of Vitest and require their blocking runner',()=>{
 const root=mkdtempSync(join(tmpdir(),'ci-probe-node-gates-'));
 try{
  for(const dir of ['ci','scripts','.github/workflows'])mkdirSync(join(root,dir),{recursive:true});
  writeFileSync(join(root,'.github/workflows/ci.yml'),'jobs:\n  quality:\n    steps:\n      - run: pnpm test:electron\n');
  writeFileSync(join(root,'vite.config.ts'),'test: {include: ["scripts/*.test.mjs"],exclude: ["scripts/probe.test.mjs"]}');
  writeFileSync(join(root,'scripts/unit.test.mjs'),'');writeFileSync(join(root,'scripts/probe.test.mjs'),'');
  writeFileSync(join(root,'ci/gate-tests.txt'),'scripts/unit.test.mjs\tall\tunit\nscripts/probe.test.mjs\tall\tprobe\n');writeFileSync(join(root,'ci/extended-tests.txt'),'');
  writeFileSync(join(root,'package.json'),JSON.stringify({scripts:{'test:electron':'node --test "scripts/probe.test.mjs"'}}));
  expect(check(root).problems).toEqual([]);expect(select({tier:'gate'},root).files).toEqual(['scripts/unit.test.mjs']);
  writeFileSync(join(root,'package.json'),JSON.stringify({scripts:{}}));expect(check(root).problems).toHaveLength(1);
 }finally{removeTempDirSync(root);}
});

it('No limits release rulings are blocking Node gates outside every Vitest shard', async () => {
  const nodeFiles = nodeGateFiles();
  const { gate } = readLists();
  const shardFiles = select({ tier: 'gate' }).files;
  for (const file of ['scripts/no-limits-live/ruling-1019.node-test.mjs', 'scripts/no-limits-live/ruling.node-test.mjs']) {
    expect(nodeFiles).toContain(file);
    expect(gate.has(file)).toBe(true);
    expect(shardFiles).not.toContain(file);
  }
  expect((await checkRepository()).problems).toEqual([]);
});

it('all 30 added release Vitest files and the Node ruling have blocking tiers',()=>{
 const rows=readFileSync(new URL('../ci/test-truth-r2-tiers.tsv',import.meta.url),'utf8').trim().split('\n').slice(1).map(line=>line.split('\t'));
 expect(rows).toHaveLength(31);
 const lists=readLists();
 for(const [path,tier,oses,reason] of rows){
  expect(tier,path).toBe('gate');expect(oses,path).toBe('all');expect(reason,path).not.toBe('');
  expect(lists.gate.has(path),path).toBe(true);expect(lists.extended.has(path),path).toBe(false);
 }
});

it('restored S4 decision-wiring tests retain both blocking tier registrations on every OS', () => {
 const lists=readLists();
 const rows=readFileSync(new URL('../ci/test-truth-1019-tiers.tsv',import.meta.url),'utf8').trim().split('\n').map(line=>line.split('\t'));
 const shards=['linux','mac','windows'].map(os=>select({tier:'gate',os}).files);
 for(const name of ['fix-round3','history-index','runtime-fixture','sable-server']){
  const path=`server/decision-wiring/${name}.test.ts`;
  expect(lists.gate.get(path)?.osText,path).toBe('all');
  expect(lists.extended.has(path),path).toBe(false);
  const registered=rows.filter(row=>row[0]===path);
  expect(registered,path).toHaveLength(1);
  expect(registered[0].slice(0,3),path).toEqual([path,'gate','all']);
  expect(registered[0][3]?.trim(),path).toBeTruthy();
  for(const files of shards)expect(files,path).toContain(path);
 }
});

it('recognises the existing blocking root Node runner without treating a nonblocking step as coverage', () => fixture((root, write) => {
  write('scripts/root.node-test.mjs', '');
  write('.github/workflows/ci.yml', 'jobs:\n  quality:\n    steps:\n      - run: sudo -E "$(command -v node)" --test scripts/root.node-test.mjs\n');
  expect(nodeGateFiles(root)).toEqual(['scripts/root.node-test.mjs']);
  expect(check(root).problems).toEqual([]);
  write('.github/workflows/ci.yml', 'jobs:\n  quality:\n    steps:\n      - run: sudo -E "$(command -v node)" --test scripts/root.node-test.mjs\n        continue-on-error: true\n');
  expect(check(root).problems).toEqual(['unwired node-test file: scripts/root.node-test.mjs (add a blocking CI/nightly Node runner)']);
}));

// Registry consumer owner: c4-misc-a2. Wipe gate producer owner: wipe-hybrid.
// MAIN RULING 1114-C4A-WIPE-WINS: the approved wipe gate covers every OS,
// including the inert shell premises; no Linux-only registration is retained.
it('merged wipe v3 regressions stay in the blocking gate on their supported systems',()=>{
 const lists=readLists();
 for(const name of ['corpus-v3','env-contract','fault-v3','mutant-v3-witness',
  'perf-v3','ruling-1114-contexts','v3-premise','v3-regressions']){
  const path=`server/wipe/${name}.test.ts`;
  expect(lists.gate.get(path)?.osText,path).toBe('all');
  expect(lists.extended.has(path),path).toBe(false);
  for(const os of ['linux','mac','windows']){
   expect(select({tier:'gate',os}).files,path).toContain(path);
  }
 }
});

it('a gate file owned by its own vitest config runs only through that config, from a blocking step', () => fixture((root, write) => {
  write('shared/wal.test.ts', '');
  write('vitest.wal.config.ts', 'const wal = ["shared/wal.test.ts"];\nexport default { test: { include: wal } };');
  write('ci/gate-tests.txt', 'shared/example.test.ts\tall\tfixture\nshared/wal.test.ts\tall\twal\n');
  expect(select({ tier: 'gate' }, root).files).toEqual(['shared/example.test.ts']);
  expect(select({ tier: 'gate', config: 'vitest.wal.config.ts' }, root).files).toEqual(['shared/wal.test.ts']);
  expect(check(root).problems).toEqual(['gate file shared/wal.test.ts runs only through vitest.wal.config.ts: add a blocking ci.yml step that runs `ci-test-tiers.mjs list --tier gate --config vitest.wal.config.ts`']);
  write('.github/workflows/ci.yml', 'jobs:\n  quality:\n    steps:\n      - run: node scripts/ci-test-tiers.mjs list --tier gate --config vitest.wal.config.ts\n        continue-on-error: true\n');
  expect(check(root).problems).toHaveLength(1);
  write('.github/workflows/ci.yml', 'jobs:\n  quality:\n    steps:\n      - run: node scripts/ci-test-tiers.mjs list --tier gate --config vitest.wal.config.ts\n');
  expect(check(root).problems).toEqual([]);
}));

it.each(['linux', 'mac', 'windows'])('the WAL suites that need the runner git-HEAD copies leave the plain %s shards for their own config', async os => {
  const plain = select({ tier: 'gate', os }).files;
  const owned = configOwnedFiles();
  for (const file of ['server/wal-transform.test.ts', 'server/wal-d13.test.ts', 'server/wal-seam-eval-behaviour.test.ts']) {
    expect(plain).not.toContain(file);
    expect(owned.get(file)?.length).toBeGreaterThan(0);
    expect(owned.get(file).flatMap(config => select({ tier: 'gate', os, config }).files)).toContain(file);
  }
  expect((await checkRepository()).problems).toEqual([]);
});

it('the own-config GATE step hands the tag filter only to configs that define those tags', async () => {
  // Vitest refuses a --tags-filter for a config with no tags, so such a config would fail the step before any test ran.
  const steps = Object.values(parse(readFileSync('.github/workflows/ci.yml', 'utf8')).jobs).flatMap(job => job.steps ?? []);
  const run = steps.find(step => step.name === 'Run the GATE files that have their own Vitest config').run;
  const configs = run.match(/for config in ([^;]+);/)[1].trim().split(/\s+/);
  const dir = mkdtempSync(join(tmpdir(), 'own-config-step-'));
  try {
    const log = join(dir, 'vitest.log');
    const stubs = `node(){ if [ "$1" = scripts/ci-test-tiers.mjs ]; then echo server/fixture.test.ts; else printf '%s\\n' "$*" >> "${log}"; fi; }; git(){ :; }\n`;
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', stubs + run], { encoding: 'utf8', env: { ...process.env, RUNNER_OS_NAME: 'ubuntu-24.04', RUNNER_TEMP: dir, WAL_PROD_HEAD_DIR: join(dir, 'wal-head') } });
    expect(result.status, result.stderr).toBe(0);
    const calls = readFileSync(log, 'utf8').trim().split('\n');
    expect(calls).toHaveLength(configs.length);
    for (const [index, config] of configs.entries()) {
      const tags = ((await import(pathToFileURL(join(process.cwd(), config)).href)).default.test?.tags ?? []).map(tag => tag.name);
      expect(calls[index]).toContain(`--config ${config}`);
      expect(calls[index].includes('--tags-filter'), config).toBe(tags.includes('nightly') && tags.includes('perf-budget'));
    }
  } finally {
    removeTempDirSync(dir);
  }
});

// MAIN ruling 2026-11-18 00:32Z (PhoneCallsSettings.test.ts): two merged branches may each publish a gate row for the same
// file. Both rows stay and the gate stays strict: the file blocks on the union of their OSes with both reasons kept.
it('a file with two valid gate rows blocks on the union of their OSes and keeps both reasons', () => fixture((root, write) => {
  write('shared/twice.test.ts', '');
  write('ci/gate-tests.txt', 'shared/example.test.ts\tall\tfixture\nshared/twice.test.ts\tlinux\tCancel stays offered\nshared/twice.test.ts\tmac\tno settings-version counter\n');
  expect(check(root).problems).toEqual([]);
  const entry = readLists(root).gate.get('shared/twice.test.ts');
  expect(entry.oses).toEqual(['linux', 'mac']);
  expect(entry.reason).toBe('Cancel stays offered; no settings-version counter');
  expect(select({ tier: 'gate', os: 'linux' }, root).files).toContain('shared/twice.test.ts');
  expect(select({ tier: 'gate', os: 'mac' }, root).files).toContain('shared/twice.test.ts');
  expect(select({ tier: 'gate', os: 'windows' }, root).files).not.toContain('shared/twice.test.ts');
  write('ci/gate-tests.txt', 'shared/example.test.ts\tall\tfixture\nshared/twice.test.ts\tall\tCancel stays offered\nshared/twice.test.ts\tlinux\tno settings-version counter\n');
  expect(readLists(root).gate.get('shared/twice.test.ts').oses).toEqual(['linux', 'mac', 'windows']);
}));

it('a public snapshot that drops a private-only directory whole passes the list check and runs every listed file it has', () => fixture((root, write) => {
  write('vite.config.ts', 'test: {include: ["shared/*.test.ts", "scripts/nested/*.test.mjs"],exclude: []}');
  write('scripts/nested/pick.test.mjs', '');
  write('shared/kept.test.ts', '');
  write('ci/extended-tests.txt', 'scripts/nested/pick.test.mjs\textended\nshared/kept.test.ts\textended\n');
  write('ci/private-only.txt', '# directory <TAB> why\nscripts/nested\treads build-host paths\n');
  // The private tree runs the private-only file like any other.
  expect(check(root).problems).toEqual([]);
  expect(select({ tier: 'extended' }, root).files).toEqual(['scripts/nested/pick.test.mjs', 'shared/kept.test.ts']);
  // The snapshot leaves the directory out whole: the check passes, names what it left out, and the list skips only that file.
  rmSync(join(root, 'scripts/nested'), { recursive: true });
  expect(check(root).problems).toEqual([]);
  expect(check(root).leftOut).toEqual(['scripts/nested/pick.test.mjs']);
  expect(select({ tier: 'extended' }, root).files).toEqual(['shared/kept.test.ts']);
  // Any other listed file the snapshot lacks still fails: one outside the private-only directories, one under a directory that is present.
  rmSync(join(root, 'shared/kept.test.ts'));
  expect(check(root).problems).toEqual(['listed but not a configured test file: shared/kept.test.ts']);
  write('shared/kept.test.ts', '');
  mkdirSync(join(root, 'scripts/nested'));
  write('scripts/nested/other.test.mjs', '');
  write('ci/extended-tests.txt', 'scripts/nested/pick.test.mjs\textended\nscripts/nested/other.test.mjs\textended\nshared/kept.test.ts\textended\n');
  expect(check(root).problems).toEqual(['listed but not a configured test file: scripts/nested/pick.test.mjs']);
  // A row needs its reason and a plain relative directory.
  write('ci/private-only.txt', 'scripts/nested\n');
  expect(() => check(root)).toThrow(/ci\/private-only\.txt:1: need "directory<TAB>why the public snapshot leaves it out"/);
  write('ci/private-only.txt', '../scripts\tescape\n');
  expect(() => check(root)).toThrow(/ci\/private-only\.txt:1: need/);
}));

it('this repository keeps its private-only tests in private CI and names every directory the public snapshot drops whole', async () => {
  const { extended, gate } = readLists();
  const rows = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../ci/private-only.txt'), 'utf8').split('\n').filter(line => line.trim() && !line.startsWith('#'));
  expect(rows.map(line => line.split('\t')[0])).toEqual(['scripts/memgate']);
  const pick = 'scripts/memgate/memgate-pick-old.test.mjs';
  expect(extended.has(pick) || gate.has(pick)).toBe(true);
  // Private trees run it; the public snapshot (no scripts/memgate at all) leaves exactly it out and still passes the check.
  const result = await checkRepository();
  expect(result.problems).toEqual([]);
  if (existsSync(join(dirname(fileURLToPath(import.meta.url)), 'memgate'))) {
    expect(result.leftOut).toEqual([]);
    expect(select({ tier: 'extended' }).files).toContain(pick);
  } else {
    expect(result.leftOut).toEqual([pick]);
    expect(select({ tier: 'extended' }).files).not.toContain(pick);
  }
});

it('a second gate row never loosens the checks: a bad row, an extended twin or a duplicate extended row still fails', () => fixture((root, write) => {
  write('shared/twice.test.ts', '');
  write('ci/gate-tests.txt', 'shared/example.test.ts\tall\tfixture\nshared/twice.test.ts\tall\tCancel stays offered\nshared/twice.test.ts\tall\n');
  expect(() => readLists(root)).toThrow(/ci\/gate-tests\.txt:3: need "path<TAB>OSes<TAB>the user failure it prevents"/);
  write('ci/gate-tests.txt', 'shared/example.test.ts\tall\tfixture\nshared/twice.test.ts\tall\tCancel stays offered\nshared/twice.test.ts\tbeos\tcounter\n');
  expect(() => readLists(root)).toThrow(/unknown OS "beos"/);
  write('ci/gate-tests.txt', 'shared/example.test.ts\tall\tfixture\nshared/twice.test.ts\tall\tCancel stays offered\nshared/twice.test.ts\tall\tCancel stays offered\n');
  expect(() => readLists(root)).toThrow(/ci\/gate-tests\.txt:3: shared\/twice\.test\.ts is listed twice with the same reason/);
  write('ci/gate-tests.txt', 'shared/example.test.ts\tall\tfixture\nshared/twice.test.ts\tall\tCancel stays offered\nshared/twice.test.ts\tlinux\tcounter\n');
  write('ci/extended-tests.txt', 'shared/twice.test.ts\textended\n');
  expect(() => readLists(root)).toThrow(/shared\/twice\.test\.ts is in both lists/);
  write('ci/gate-tests.txt', 'shared/example.test.ts\tall\tfixture\n');
  write('ci/extended-tests.txt', 'shared/twice.test.ts\textended\nshared/twice.test.ts\textended\n');
  expect(() => readLists(root)).toThrow(/ci\/extended-tests\.txt:2: shared\/twice\.test\.ts is listed twice/);
}));

it('runs positive file-store skill approvals on Linux and Mac and keeps the Windows refusal witness', () => {
  const positive = ['api', 'bounds', 'crash-process', 'settlement'].map(name => `server/skill-switch-${name}.test.ts`);
  for (const os of ['linux', 'mac']) {
    expect(select({ tier: 'gate', os }).files).toEqual(expect.arrayContaining(positive));
  }
  const windows = select({ tier: 'gate', os: 'windows' }).files;
  for (const file of positive) expect(windows).not.toContain(file);
  expect(windows).toContain('server/skill-switch-storage.test.ts');
});

// SC11: a Windows shard passed while room, delegation and folder-trust gate rows marked `all` skipped their whole body there
// through `const posixOnly = describe.skipIf(process.platform === "win32")`. check (ci.yml "Every Vitest file is classified")
// refuses a row that claims an OS its file skips, whether the guard is written inline or through such an alias, at the top
// level or on each test inside a plain describe (backup-restore-roundtrip skipped every test on Windows that way).
it.each([
  ['an alias', 'const posixOnly = describe.skipIf(process.platform === "win32");\n\nposixOnly("rooms", () => {});\n'],
  ['an inline guard', 'describe.skipIf(process.platform === "win32")("rooms", () => {});\n'],
  ['a platform boolean', 'const windows = process.platform === "win32";\n\ndescribe.skipIf(windows)("rooms", () => {});\n'],
  ['a negated platform boolean', 'const posix = process.platform !== "win32";\n\ndescribe.skipIf(!posix)("rooms", () => {});\n'],
  ['a guard on each test inside a plain describe', 'describe("rooms", () => {\n  it.skipIf(process.platform === "win32")("waits", () => {});\n  it.skipIf(process.platform === "win32")("delegates", () => {});\n});\n'],
  ['an alias on each test inside a plain describe', 'const posixIt = it.skipIf(process.platform === "win32");\n\ndescribe("rooms", () => {\n  posixIt("waits", () => {});\n});\n'],
  ['a guarded describe whose tests carry no guard of their own', 'describe.skipIf(process.platform === "win32")("rooms", () => {\n  it("waits", () => {});\n});\n'],
])('a gate row marked all is refused when its file skips Windows through %s', (_label, source) => fixture((root, write) => {
  write('shared/example.test.ts', source);
  expect(check(root).problems).toEqual(['gate file shared/example.test.ts claims windows but its whole body skips there (runs on linux+mac): make it run there or list only linux+mac']);
  write('ci/gate-tests.txt', 'shared/example.test.ts\tlinux+mac\tfixture\n');
  expect(check(root).problems).toEqual([]);
}));

it('reads an imported platform flag only when a test guard can use it', () => fixture((root, write) => {
  write('shared/flags.ts', 'export const local = process.platform === "linux";');
  const header = 'import { local } from "./flags.ts";\n';
  const read = vi.spyOn(fs, 'readFileSync');
  try {
    syncBuiltinESMExports();
    write('shared/example.test.ts', header + 'it("runs", () => use(local));');
    expect(check(root).problems).toEqual([]);
    expect(read.mock.calls.map(([path]) => path)).not.toContain(join(root, 'shared/flags.ts'));
    write('shared/example.test.ts', header + 'it.runIf(local)("runs", () => {});');
    expect(check(root).problems).toEqual([expect.stringContaining('a platform guard decides')]);
    expect(read.mock.calls.map(([path]) => path)).toContain(join(root, 'shared/flags.ts'));
  } finally {
    read.mockRestore();
    syncBuiltinESMExports();
  }
}));

// A platform guard the checker cannot read (a compound, or a constant set from the platform) must not pass as all:
// 26 gate rows marked all skipped an OS that way (Linux-only mounts, no restic, bash or raw age on Windows, Windows-only addons).
it.each([
  ['a compound platform boolean', 'const LOCAL = process.platform === "linux" && mounts();\n\nit.runIf(LOCAL)("rooms", () => {});\n'],
  ['a constant set from the platform', 'const BASH = process.platform === "win32" ? null : "/bin/bash";\n\ndescribe.skipIf(!BASH)("rooms", () => {});\n'],
  ['an inline compound guard', 'describe.skipIf(!built || process.platform !== "linux")("rooms", () => {});\n'],
  ['a constant imported from a module that sets it from the platform', 'import { pinned as rawHost } from "./guards.ts";\n\ndescribe.skipIf(!rawHost)("rooms", () => {});\n'],
  ['a function imported from a module whose signature reads such a constant', 'import { unavailable } from "./guards.ts";\n\nit.skipIf(unavailable())("rooms", () => {});\n'],
  ['a constant computed from such a function', 'import { unavailable } from "./guards.ts";\n\nconst noHost = unavailable();\n\ndescribe.skipIf(noHost)("rooms", () => {});\n'],
  ['such a constant on each test inside a plain describe', 'import { unavailable } from "./guards.ts";\n\nconst noHost = unavailable();\n\ndescribe("rooms", () => {\n  it.skipIf(noHost)("waits", () => {});\n});\n'],
  ['such a constant on a describe around unguarded tests', 'import { unavailable } from "./guards.ts";\n\nconst noHost = unavailable();\n\ndescribe.skipIf(noHost)("rooms", () => {\n  it("waits", () => {});\n});\n'],
])('a gate row marked all is refused when %s decides where its file runs', (_label, source) => fixture((root, write) => {
  write('shared/guards.ts', 'export const pinned = pinFor(process.platform, process.arch) !== null;\nexport function unavailable(host = pinned) { return !host; }\n');
  write('shared/example.test.ts', source);
  expect(check(root).problems).toEqual(['gate file shared/example.test.ts claims all but a platform guard decides where its whole body runs: list the OSes it runs on (linux+mac+windows when it runs on all three)']);
  write('ci/gate-tests.txt', 'shared/example.test.ts\tlinux\tfixture\n');
  expect(check(root).problems).toEqual([]);
}));

// A test runs only where its own guard and every enclosing guard let it: a describe that skips mac around a test that skips
// Windows runs on linux alone.
it('a guard inside a guarded describe narrows it further', () => fixture((root, write) => {
  write('shared/example.test.ts', 'describe.skipIf(process.platform === "darwin")("rooms", () => {\n  it.skipIf(process.platform === "win32")("waits", () => {});\n});\n');
  expect(check(root).problems).toEqual(['gate file shared/example.test.ts claims mac+windows but its whole body skips there (runs on linux): make it run there or list only linux']);
  write('ci/gate-tests.txt', 'shared/example.test.ts\tlinux\tfixture\n');
  expect(check(root).problems).toEqual([]);
}));

it.each([
  ['a plain describe with one unguarded test', 'describe("rooms", () => {\n  it.skipIf(process.platform === "win32")("waits", () => {});\n  it("delegates", () => {});\n});\n'],
  ['a one-line describe beside a guarded one', 'describe("rooms", () => { it("delegates", () => {}); });\n\ndescribe("folders", () => {\n  it.skipIf(process.platform === "win32")("waits", () => {});\n});\n'],
])('%s still runs everywhere', (_label, source) => fixture((root, write) => {
  write('shared/example.test.ts', source);
  expect(check(root).problems).toEqual([]);
}));

it('a guard on something other than the platform still reads as all', () => fixture((root, write) => {
  write('shared/example.test.ts', 'const DB = hasDatabase();\n\ndescribe.skipIf(!DB)("rooms", () => {});\n');
  expect(check(root).problems).toEqual([]);
}));

it.each(['server/room-delegation-wait-api.test.ts', 'server/room-turn-engine-api.test.ts', 'server/folder-trust-api.test.ts'])('%s runs on the Windows gate (SC11)', async file => {
  expect(select({ tier: 'gate', os: 'windows' }).files).toContain(file);
  expect((await checkRepository()).problems.filter(problem => problem.includes(file))).toEqual([]);
});

// SC13: a human spec that can never run passes its CI job as "skipped" (setup-first-run and setup-blocked were file-wide
// test.skip(true); first-run-import skipped unless project "desktop" while only the "first-run" config ran it).
// check (ci.yml "Every Vitest file is classified") refuses both shapes.
it.each([
  ['a file-wide skip', 'setup-dead.human.spec.ts', 'test.skip(true, "blocked");\n', 'human spec src/e2e/setup-dead.human.spec.ts skips tests unconditionally (test.skip(true), test.skip() or test.describe.skip): make it run or delete it'],
  ['a skipped describe', 'setup-dead.human.spec.ts', 'test.describe("checklist", () => {\n  test.describe.skip("blocked", () => {});\n});\n',
    'human spec src/e2e/setup-dead.human.spec.ts skips tests unconditionally (test.skip(true), test.skip() or test.describe.skip): make it run or delete it'],
  ['a project no config running it defines', 'first-run-dead.human.spec.ts', 'test("import", async ({}, info) => {\n  test.skip(info.project.name !== "desktop", "one journey");\n});\n',
    'human spec src/e2e/first-run-dead.human.spec.ts runs only on project "desktop", which no config running it defines (first-run): it never runs'],
])('a human spec that never runs is refused: %s', (_label, name, source, problem) => fixture((root, write) => {
  write('playwright.config.ts', 'export default { testIgnore: ["**/first-run-*.human.spec.ts", "**/first-run-dead.human.spec.ts"], projects: [{ name: "desktop" }, { name: "mobile" }] };\n');
  write('playwright.first-run.config.ts', 'export default { testMatch: "first-run-*.human.spec.ts", projects: [{ name: "first-run" }] };\n');
  write(`src/e2e/${name}`, source);
  expect(check(root).problems).toEqual([problem]);
  write(`src/e2e/${name}`, source.replace('test.skip(true, "blocked");', 'test("runs", () => {});').replace('test.describe.skip(', 'test.describe(').replace('"desktop"', '"first-run"'));
  expect(check(root).problems).toEqual([]);
}));

it('no gate row in this repository claims an OS its file skips (SC11)', async () => {
  expect((await checkRepository()).problems.filter(problem => problem.startsWith('gate file '))).toEqual([]);
});

it('no human spec in this repository is dead (SC13)', async () => {
  expect((await checkRepository()).problems.filter(problem => problem.startsWith('human spec '))).toEqual([]);
});

// SC11b: a gate file whose every test reported skipped passed its shard with nothing tested, whatever guard skipped it (here a
// runtime probe no source reading can see). Each gate Vitest step writes Vitest's JSON report; ci.yml's "List GATE files whose
// tests all skipped" step reads them. This runs two real Vitest runs on fixture files (a shard and a standard-user run), then
// that step's own script on their reports.
const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const ciSteps = () => parse(readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf8')).jobs.vitest.steps;
it('the gate step fails if every test in a required file skipped on that OS (SC11b)', () => fixture((root, write) => {
  for (const file of ['scripts/ci-test-tiers.mjs', 'scripts/run-isolated-human-specs.mjs']) copyFileSync(join(REPO, file), join(root, file));
  symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'), 'junction');
  const probe = 'globalThis.fixtureHost === undefined';
  write('shared/rooms.test.mjs', `describe.skipIf(${probe})("rooms", () => {\n  it("waits", () => {});\n  it("delegates", () => {});\n});\n`);
  write('shared/folders.test.mjs', `it.skipIf(${probe})("trusts", () => {});\nit("lists", () => {});\n`);
  write('shared/shadow.test.mjs', `it.skipIf(${probe})("closes", () => {});\n`);
  write('shared/slow.test.mjs', 'it("soaks", { tags: ["nightly"] }, () => {});\n');
  write('shared/linux.test.mjs', `it.skipIf(${probe})("mounts", () => {});\n`);
  write('shared/macshadow.test.mjs', `it.skipIf(${probe})("closes", () => {});\n`);
  write('shared/broken.test.mjs', `it.skipIf(${probe})("trusts", () => {});\nit("lists", () => { throw new Error("fixture failure"); });\n`);
  write('shared/wal.test.mjs', `it("soaks", { tags: ["perf-budget"] }, () => {});\nit.skipIf(${probe})("recovers", () => {});\n`);
  write('ci/gate-tests.txt', ['example', 'rooms', 'folders', 'shadow', 'macshadow', 'broken', 'slow', 'wal'].map(name => `shared/${name}.test.${name === 'example' ? 'ts' : 'mjs'}\tall\tfixture\n`).join('') + 'shared/linux.test.mjs\tlinux\tfixture\n');
  write('ci/skip-by-design.txt', 'shared/shadow.test.mjs\twindows\tfixture skips it on purpose\nshared/macshadow.test.mjs\tmac\tfixture skips it on mac only\n');
  const temp = join(root, 'runner-temp');
  mkdirSync(join(temp, 'winrt'), { recursive: true });
  const tags = '[{ name: "nightly" }, { name: "perf-budget" }]';
  write('vitest.shard.config.mjs', `export default { test: { include: ["shared/*.test.mjs"], exclude: ["shared/wal.test.mjs"], tags: ${tags} } };\n`);
  write('vitest.wal.config.mjs', `export default { test: { include: ["shared/wal.test.mjs"], tags: ${tags} } };\n`);
  for (const [config, report] of [['vitest.shard.config.mjs', 'vitest-gate.json'], ['vitest.wal.config.mjs', 'winrt/vitest-gate-standard-user.json']]) {
    const run = spawnSync(process.execPath, [join(REPO, 'node_modules/vitest/vitest.mjs'), 'run', '--root', root, '--config', join(root, config), '--globals',
      '--tags-filter=!nightly && !perf-budget', '--reporter=default', '--reporter=json', `--outputFile.json=${join(temp, report)}`], { cwd: root, encoding: 'utf8', timeout: 120_000 });
    expect(existsSync(join(temp, report)), run.stdout + run.stderr).toBe(true);
  }
  const script = ciSteps().find(step => step.name === 'List GATE files whose tests all skipped')?.run ?? '';
  const step = spawnSync('bash', ['-c', script], { cwd: root, encoding: 'utf8', env: { ...process.env, RUNNER_OS_NAME: 'windows-latest', RUNNER_TEMP: temp } });
  expect(step.status, step.stdout + step.stderr).toBe(1);
  const errors = step.stdout.split('\n').filter(line => line.startsWith('::error file=')).map(line => line.slice('::error file='.length, line.indexOf('::', 2)));
  expect(errors).toEqual(['shared/macshadow.test.mjs', 'shared/rooms.test.mjs', 'shared/wal.test.mjs']);
  // The exact list above excludes partial skips, failing files, and declared exceptions.
  // A report with executed checks passes, and a missing report fails.
  const skipped = (...args) => spawnSync(process.execPath, ['scripts/ci-test-tiers.mjs', 'skipped', '--os', 'windows', ...args], { cwd: root, encoding: 'utf8' });
  const reports = ['vitest-gate.json', 'winrt/vitest-gate-standard-user.json'].flatMap(report => ['--report', join(temp, report)]);
  const strict = skipped('--error', ...reports);
  expect(strict.stdout.split('\n').filter(line => line.startsWith('::error file=')).length, strict.stdout + strict.stderr).toBe(3);
  expect(strict.status).toBe(1);
  const shard = JSON.parse(readFileSync(join(temp, 'vitest-gate.json'), 'utf8'));
  write('runner-temp/ran.json', JSON.stringify({ ...shard, testResults: shard.testResults.filter(result => /(folders|broken)\.test/.test(result.name)) }));
  const ran = skipped('--error', '--report', join(temp, 'ran.json'));
  expect(ran.stdout, ran.stderr).toContain('0 gate file(s) for windows reported every test skipped');
  expect(ran.status).toBe(0);
  const none = skipped('--error');
  expect(none.stdout).toContain('::error::no Vitest JSON report');
  expect(none.status).toBe(1);
}), 150_000);

it('every gate Vitest run writes its report and a later step lists the all-skipped gate files from them (SC11b)', () => {
  const steps = ciSteps();
  const at = name => steps.findIndex(step => step.name === name);
  const shard = at('Run Vitest shard'), owned = at('Run the GATE files that have their own Vitest config');
  const root = at('Run the root-only placeholder-launcher test as root'), standard = at('Round trip as a standard Windows user');
  const report = '--reporter=default --reporter=github-actions --reporter=json';
  expect(steps[shard].id).toBe('vitest-shard');
  expect(steps[shard].if).toBe("inputs.vitest_file == ''");
  expect(steps[shard].run).toContain(`${report} --outputFile.json="$RUNNER_TEMP/vitest-gate.json" --reporter=./scripts/ci-file-start-reporter.mjs`);
  expect(steps[owned].run).toContain(`${report} --outputFile.json="$RUNNER_TEMP/vitest-gate-$config.json"`);
  expect(steps[root].run).toContain(`${report} --outputFile.json="$RUNNER_TEMP/vitest-gate-root.json"`);
  expect(steps[standard].run).toContain("REPORT = Join-Path $out 'vitest-gate-standard-user.json'");
  const launcher = readFileSync(join(REPO, 'scripts/ci-windows-standard-user.ps1'), 'utf8');
  expect(launcher).toContain("$files = @('server/installation-windows-backup-roundtrip.test.ts')");
  expect(launcher).toContain(`run ${report} "--outputFile.json=$($values.REPORT)" @files`);
  const index = at('List GATE files whose tests all skipped');
  const list = steps[index] ?? {};
  expect(list.run).toContain('for report in "$RUNNER_TEMP"/vitest-gate*.json "$RUNNER_TEMP"/winrt/vitest-gate*.json; do if [ -e "$report" ]; then reports+=(--report "$report"); fi; done');
  expect(list.run).toContain('node scripts/ci-test-tiers.mjs skipped --error --os "$os" "${reports[@]}"');
  expect(index).toBeGreaterThan(Math.max(shard, owned, root, standard));
  expect(list.if).toBe("${{ !cancelled() && (steps.vitest-shard.outcome == 'success' || steps.vitest-shard.outcome == 'failure') }}");
  expect(list['continue-on-error']).toBeUndefined();
});

it.each([
  ['Windows hide generated and preload regressions', 'shared/win-hide-generated.node-test.mjs'],
  ['Windows desktop gate fail-closed checks and parsing', 'scripts/windows-hide-gate-checks.test.ps1'],
])('the Linux quality job runs %s', (name, entry) => {
  const quality = parse(readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf8')).jobs.quality;
  expect(quality.strategy.matrix.os).toMatch(/"ubuntu-[^"]+"/);
  const step = quality.steps.find(step => step.name === name);
  expect(step?.if).toBe("runner.os == 'Linux'");
  expect(step?.run).toContain(entry);
});

it('every by-design skip names a gate file and its reason (SC11b)', () => fixture((root, write) => {
  write('ci/skip-by-design.txt', 'shared/gone.test.ts\twindows\tfixture\n');
  expect(check(root).problems).toEqual(['ci/skip-by-design.txt:1: shared/gone.test.ts is not a gate file']);
  write('ci/skip-by-design.txt', 'shared/example.test.ts\twindows\n');
  expect(() => check(root)).toThrow('ci/skip-by-design.txt:1: need "path<TAB>OSes<TAB>why it skips there"');
  write('ci/skip-by-design.txt', 'shared/example.test.ts\twindows\tfixture\nshared/example.test.ts\tmac\tfixture\n');
  expect(() => check(root)).toThrow('ci/skip-by-design.txt:2: shared/example.test.ts is listed twice');
}));

it('the full Mac gate also rejects a required file with no executed tests (SC11b)', () => {
  const jobs = parse(readFileSync(join(REPO, '.github/workflows/mac-full.yml'), 'utf8')).jobs;
  const step = Object.values(jobs).flatMap(job => job.steps).find(step => step.name === 'List GATE files whose tests all skipped');
  expect(step?.run).toContain('node scripts/ci-test-tiers.mjs skipped --error --os mac "${reports[@]}"');
  expect(step?.['continue-on-error']).toBeUndefined();
});

// SC11: run-node hands node its preload as a file: URL. A bare path dies before any test runs on Windows ('C:' reads as a URL
// scheme) and under a checkout path with a %XX in it.
it('run-node starts node --test with its preload from any checkout path', () => {
  const run = spawnSync(process.execPath, ['scripts/ci-test-tiers.mjs', 'run-node', 'scripts/patch-updater-no-shell-execute.node-test.mjs'], { cwd: REPO, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' }, timeout: 120_000 });
  expect(run.stdout + run.stderr, 'the run-node preload did not load').not.toMatch(/ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_ESM_URL_SCHEME/);
  expect(run.status, run.stdout + run.stderr).toBe(0);
});

it('the tier check every wave runs fails when the release run\'s capability db check would (MAIN-RULING RELEASE BLOCKER CAPDB)', () => fixture((root, write) => {
  // The release job runs `node scripts/build-capability-db.mjs --check`; here it fails the way rehearsal 1.0.26 did.
  write('scripts/build-capability-db.mjs', 'console.error("capability db: New route families need a place in scripts/build-capabilities.mjs: backup"); process.exit(1);\n');
  expect(check(root).problems.filter(problem => problem.startsWith('capability db:'))).toEqual(['capability db: `node scripts/build-capability-db.mjs --check` failed: capability db: New route families need a place in scripts/build-capabilities.mjs: backup']);
  // Only `--check` validates without writing shared/capability-db.ts; any other call fails here.
  write('scripts/build-capability-db.mjs', 'console.log("capability db up to date"); process.exit(process.argv.includes("--check") ? 0 : 1);\n');
  expect(check(root).problems).toEqual([]);
}));
