import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { tmpdir } from 'node:os';
import { it, expect } from 'vitest';
import { check, select, expandNodeTests, nodeGateFiles, readLists, configOwnedFiles } from './ci-test-tiers.mjs';
import { removeTempDirSync } from '../server/testing/cleanup.ts';

it.each(['linux', 'mac', 'windows'])('notification HTTP answers block the %s gate', os => {
  expect(select({ tier: 'gate', os }).files).toContain('server/desktop-attention-http.test.ts');
});

it.each(['server/approve-all-thread-http.test.ts', 'server/approve-all-thread-apply-http.test.ts'])('%s blocks the Windows gate', file => {
  expect(select({ tier: 'gate', os: 'windows' }).files).toContain(file);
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

it('No limits release rulings are blocking Node gates outside every Vitest shard',()=>{
 for(const path of ['scripts/no-limits-live/ruling-1019.node-test.mjs','scripts/no-limits-live/ruling.node-test.mjs']) {
  expect(nodeGateFiles()).toContain(path);
  expect(readLists().gate.has(path)).toBe(true);
  expect(select({tier:'gate'}).files).not.toContain(path);
 }
 expect(check().problems).toEqual([]);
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

it.each(['linux', 'mac', 'windows'])('the WAL suites that need the runner git-HEAD copies leave the plain %s shards for their own config', os => {
  const plain = select({ tier: 'gate', os }).files;
  const owned = configOwnedFiles();
  for (const file of ['server/wal-transform.test.ts', 'server/wal-d13.test.ts', 'server/wal-seam-eval-behaviour.test.ts']) {
    expect(plain).not.toContain(file);
    expect(owned.get(file)?.length).toBeGreaterThan(0);
    expect(owned.get(file).flatMap(config => select({ tier: 'gate', os, config }).files)).toContain(file);
  }
  expect(check().problems).toEqual([]);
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
// refuses a row that claims an OS its file skips, whether the guard is written inline or through such an alias.
it.each([
  ['an alias', 'const posixOnly = describe.skipIf(process.platform === "win32");\n\nposixOnly("rooms", () => {});\n'],
  ['an inline guard', 'describe.skipIf(process.platform === "win32")("rooms", () => {});\n'],
])('a gate row marked all is refused when its file skips Windows through %s', (_label, source) => fixture((root, write) => {
  write('shared/example.test.ts', source);
  expect(check(root).problems).toEqual(['gate file shared/example.test.ts claims windows but its whole body skips there (runs on linux+mac): make it run there or list only linux+mac']);
  write('ci/gate-tests.txt', 'shared/example.test.ts\tlinux+mac\tfixture\n');
  expect(check(root).problems).toEqual([]);
}));

it.each(['server/room-delegation-wait-api.test.ts', 'server/room-turn-engine-api.test.ts', 'server/folder-trust-api.test.ts'])('%s runs on the Windows gate (SC11)', file => {
  expect(select({ tier: 'gate', os: 'windows' }).files).toContain(file);
  expect(check().problems.filter(problem => problem.includes(file))).toEqual([]);
});
