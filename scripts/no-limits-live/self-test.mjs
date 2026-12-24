import { evidencePath, assertExternalEvidencePath } from '../evidence-path.mjs';
// Offline qualification of the gate itself. This is never a release PASS.
import {runChild} from './run-child.mjs';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
if(process.argv.includes('--release'))throw Error('Use run.mjs --live --release for release admission');
const out=assertExternalEvidencePath(resolve(process.argv[2]??evidencePath('scripts/no-limits-live/evidence/self-test')));mkdirSync(out,{recursive:true});
const stages=[
 ['contracts',['--experimental-strip-types','--test','scripts/no-limits-live/correction.node-test.mjs','scripts/no-limits-live/ruling.node-test.mjs','scripts/no-limits-live/cli.node-test.mjs','scripts/no-limits-live/release-legs.node-test.mjs','scripts/no-limits-live/predicate.node-test.mjs','scripts/nolim-replay/ruling.node-test.mjs','scripts/nolim-replay/release-ruling.node-test.mjs']],
 ['gate-mutants',['scripts/no-limits-live/qualify-mutants.mjs',join(out,'mutants')]],
 ['review-mutants',['scripts/no-limits-live/qualify-afix-mutants.mjs',join(out,'review-mutants')]],
 ['candidate-mutant',['scripts/no-limits-live/qualify-product-mutant.mjs',join(out,'candidate-mutant')]],
];
const report={mode:'fake-only gate qualification',releaseGate:false,stages:[],verdict:'FAIL'};
// No stage reads another's output and none rewrites the tree, so they run side by side; the report keeps their order.
const results=await Promise.all(stages.map(([,args])=>runChild(args,{cwd:root,timeout:180000})));
for(const [index,[name]]of stages.entries()){
 const result=results[index];
 writeFileSync(join(out,name+'.log'),(result.stdout??'')+(result.stderr??''));
 report.stages.push({name,exit:result.status,verdict:result.status===0?'PASS':'FAIL'});
}
report.verdict=report.stages.every(s=>s.verdict==='PASS')?'PASS':'FAIL';
writeFileSync(join(out,'verdict.json'),JSON.stringify(report,null,2)+'\n');
console.log(`GNL-QUALIFICATION ${report.verdict} releaseGate=false`);if(report.verdict!=='PASS')process.exitCode=1;
