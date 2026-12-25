// Blocking Node runner for the same fake-only mutation qualifiers used by self-test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { safeWipeSync } from '../../server/testing/safe-wipe.mjs';
// These are independent CLI children, not Node test-runner IPC workers.
const cliEnv={...process.env};delete cliEnv.NODE_TEST_CONTEXT;
for (const script of ['qualify-mutants.mjs', 'qualify-product-mutant.mjs', 'self-test.mjs', 'qualify-native-mutant.mjs', 'qualify-bindings-mutants.mjs', 'qualify-ci-mutants.mjs']) {
  test(`gate qualifier ${script} kills every activated mutant`, { timeout: 180000 }, t => {
    const preserve=Boolean(process.env.GNL_QUALIFICATION_OUT);
    const out = preserve ? resolve(process.env.GNL_QUALIFICATION_OUT,script.replace('.mjs','')) : mkdtempSync(join(tmpdir(), 'gnl-ci-qualification-'));
    mkdirSync(out,{recursive:true});
    try {
      const result = spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL(script, import.meta.url)), out], {
        encoding: 'utf8', timeout: 175000, env:cliEnv,
      });
      for(const file of ['verdict.json','candidate-mutant/verdict.json'])try{const {rows}=JSON.parse(readFileSync(join(out,file)));if(rows)t.diagnostic(`ROW-TIMES ${JSON.stringify(rows)}`);}catch{/* this qualifier writes no rows there */}
      if(result.status!==0){
        try{const r=JSON.parse(readFileSync(join(out,'verdict.json')));console.log(JSON.stringify(r));
          for(const b of r.baselines??[])if(b.verdict!=='PASS')console.log(readFileSync(join(out,`control-${b.test.replaceAll('/','-')}.log`),'utf8'));
        }catch{};
      }
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const report = JSON.parse(readFileSync(join(out, 'verdict.json')));
      assert.equal(report.verdict, 'PASS'); assert.equal(report.releaseGate, false);
    } finally { if(!preserve)safeWipeSync(out); }
  });
}
test('a red control suite cannot be counted as killing gate mutants', { timeout: 180000 }, () => {
  const out = mkdtempSync(join(tmpdir(), 'gnl-red-control-'));
  try {
    const control = spawnSync(process.execPath, ['--experimental-strip-types', '--test', '--test-name-pattern=live runner retains', fileURLToPath(new URL('ruling.node-test.mjs', import.meta.url))], { encoding: 'utf8', timeout: 30000, env:cliEnv });
    if (control.status !== 0) console.log('CORRELATION-CONTROL exit=' + control.status + '\n' + control.stdout + control.stderr);
    const preload = join(out, 'red-control.mjs');
    const target = new URL('./ruling.node-test.mjs', import.meta.url).href;
    const injected="\ntest('injected red control',()=>assert.fail('control must block qualification'));\n";
    const source = `import {registerHooks} from 'node:module';registerHooks({load(url,ctx,next){const r=next(url,ctx);if(url===${JSON.stringify(target)}){const s=typeof r.source==='string'?r.source:Buffer.from(r.source).toString();return {...r,source:s+${JSON.stringify(injected)}};}return r;}});`;
    // The qualifier must run the normal control before installing any mutant.
    // Its temporary mutant loaders intentionally replace this NODE_OPTIONS.
    // Each control writes when it started, and again when it ended, so the overlap below is what really ran, not what the qualifier says.
    // One cut off at its own limit is killed on Windows without an exit event: it started, but has no end and proves no overlap.
    const spans = join(out, 'spans'); mkdirSync(spans);
    const span = `import {writeFileSync} from 'node:fs';if(process.env.NODE_TEST_CONTEXT){const from=Date.now(),mark=to=>writeFileSync(${JSON.stringify(spans+'/')}+process.pid+'-'+from,JSON.stringify({file:process.argv[1],from,to}));mark();process.on('exit',()=>mark(Date.now()));}`;
    writeFileSync(preload, source + span);
    const result = spawnSync(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('qualify-mutants.mjs', import.meta.url)), join(out, 'report')], {
      encoding: 'utf8', timeout: 175000, env: { ...cliEnv, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` },
    });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const report = JSON.parse(readFileSync(join(out, 'report/verdict.json')));
    assert.equal(report.verdict, 'FAIL');
    assert.ok(report.baselines.some(b => b.verdict === 'FAIL'));
    assert.ok(report.mutants.every(m => !m.killed));
    assert.equal(control.status, 0, control.stdout + control.stderr);
    // One at a time, a slow Windows runner needs the whole limit above for these children alone.
    const all = readdirSync(spans).map(name => JSON.parse(readFileSync(join(spans, name), 'utf8')));
    const ran = report.baselines.map(b => all.filter(s => s.file.replaceAll('\\', '/').endsWith(b.test)));
    assert.deepEqual(ran.map(s => s.length), report.baselines.map(() => 1), `every control starts once: ${JSON.stringify(all.map(s => s.file))}`);
    assert.ok(ran.some(([a], i) => ran.some(([b], j) => i !== j && b.from <= a.from && a.from < b.to)), 'controls run side by side');
  } finally { safeWipeSync(out); }
});
