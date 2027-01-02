import { evidencePath, assertExternalEvidencePath } from '../evidence-path.mjs';
// Offline qualification of the gate itself. This is never a release PASS.
import {runChild} from './run-child.mjs';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
if(process.argv.includes('--release'))throw Error('Use run.mjs --live --release for release admission');
const out=assertExternalEvidencePath(resolve(process.argv[2]??evidencePath('scripts/no-limits-live/evidence/self-test')));mkdirSync(out,{recursive:true});
const gateOut=join(out,'mutants');
const gateVerdict=join(gateOut,'verdict.json');
mkdirSync(gateOut,{recursive:true});
writeFileSync(gateVerdict,'{"baselines":[]}\n');
const contracts=['scripts/no-limits-live/correction.node-test.mjs','scripts/no-limits-live/ruling.node-test.mjs','scripts/no-limits-live/cli.node-test.mjs','scripts/no-limits-live/release-legs.node-test.mjs','scripts/no-limits-live/predicate.node-test.mjs','scripts/nolim-replay/ruling.node-test.mjs','scripts/nolim-replay/release-ruling.node-test.mjs'];
const stages=[
 ['gate-mutants',['scripts/no-limits-live/qualify-mutants.mjs',gateOut]],
 ['review-mutants',['scripts/no-limits-live/qualify-afix-mutants.mjs',join(out,'review-mutants')]],
 ['candidate-mutant',['scripts/no-limits-live/qualify-product-mutant.mjs',join(out,'candidate-mutant')]],
];
const report={mode:'fake-only gate qualification',releaseGate:false,stages:[],verdict:'FAIL'};
// No stage reads another's output and none rewrites the tree, so they run side by side; the report keeps their order.
const results=await Promise.all(stages.map(([,args])=>runChild(args,{cwd:root,timeout:180000})));
for(const [index,[name]]of stages.entries()){
 const result=results[index];
 const output=(result.stdout??'')+(result.stderr??'');
 writeFileSync(join(out,name+'.log'),output);
 if(result.status!==0)console.error(`${name} failed (${result.signal??result.status})\n${output.slice(-12000)}`);
 report.stages.push({name,exit:result.status,verdict:result.status===0?'PASS':'FAIL'});
}
// Every contract already runs as an unmodified control before the gate mutants.
let controls=[];
try{controls=JSON.parse(readFileSync(gateVerdict,'utf8')).baselines??[];}catch{/* A missing receipt fails below. */}
const contractRows=contracts.map(test=>controls.find(control=>control.test===test)??{test,exit:null,verdict:'FAIL'});
const contractsPassed=contractRows.every(row=>row.exit===0&&row.verdict==='PASS');
writeFileSync(join(out,'contracts.log'),JSON.stringify(contractRows,null,2)+'\n');
report.stages.unshift({name:'contracts',exit:contractsPassed?0:1,verdict:contractsPassed?'PASS':'FAIL'});
report.verdict=report.stages.every(s=>s.verdict==='PASS')?'PASS':'FAIL';
writeFileSync(join(out,'verdict.json'),JSON.stringify(report,null,2)+'\n');
console.log(`GNL-QUALIFICATION ${report.verdict} releaseGate=false`);if(report.verdict!=='PASS')process.exitCode=1;
