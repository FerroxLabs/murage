// Network-free regression controls and mutants in a disposable source copy.
import {cpSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,writeFileSync,symlinkSync,rmSync,existsSync,realpathSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {verifyDecisionMutant} from './test-truth/decision-mutant.test-helper.mjs';
import {randomUUID} from 'node:crypto';
const source=realpathSync(process.cwd());
const destination=process.env.W1SEC_EVIDENCE_DIR ?? join(tmpdir(),'w1sec-evidence-'+randomUUID());
if(!destination||!isAbsolute(destination))throw Error('W1SEC_EVIDENCE_DIR must name an absolute job directory outside the repository');
const out=resolve(destination);
// Resolve existing ancestors before creating anything, including symlink aliases.
let ancestor=out;
while(!existsSync(ancestor))ancestor=dirname(ancestor);
const physical=resolve(realpathSync(ancestor),relative(ancestor,out));
if(physical===source||physical.startsWith(source+sep))throw Error('W1SEC_EVIDENCE_DIR must be outside the repository');
mkdirSync(out,{recursive:true});
if(process.argv.includes('--check-output')){console.log('External evidence directory accepted');process.exit(0);}
const root=mkdtempSync(join(tmpdir(),'w1sec-mutants-'));
const file='server/decision/pi-projection-security.test.ts',results=[];
const args=['node_modules/vitest/vitest.mjs','run',file,'--maxWorkers=1'];
const pins=[
 ['exact Pi edit projection',"expect(d.decide(h,base).kind).toBe('refuse')"],
 ['a downgrade before registration',"expect(d.decide(h,baseRun).kind).toBe('refuse')"],
 ['native content hashing',"expect(outcome.kind).toBe('card');expect(base).not.toHaveBeenCalled();"],
 ['losing ',"expect(d.decide(d.openRequest({kind:'engine',threadId:'t',requestId:'field'}),baseRun).kind).toBe('refuse')"],
 ['a complete small Pi edit',"expect(d.decide(h,base).kind).toBe('run');expect(base).toHaveBeenCalledTimes(1);"],
 ['No limits runs the exact oversized protected Pi edit',"expect(d.decide(h,base).kind).toBe('run');expect(base).not.toHaveBeenCalled();"],
 ['No limits checks a native wipe operand beyond',"expect(outcome.kind).toBe('card');await d.presentApproval"],
 ['the same oversized capture path retains a real home wipe',"expect(outcome.kind).toBe('card');\n  await d.presentApproval"],
 ['No limits runs the oversized ordinary edit',"expect(outcome.kind).toBe('run');expect(d.openApprovals('t')).toHaveLength(0);"],
 ['missing engine metadata fails the contract',"expect(requiredFields(undefined,resolveCall(call),call)).toEqual({ok:false,field:'engine'})"],
 ['missing engine metadata cannot validate',"expect(requiredFields(undefined,{kind:'unstamped'},call)).toEqual({ok:false,field:'engine'})"],
 ['frozen BASE calls without engine metadata',"expect(requiredFields(undefined,resolveCall(call),call),row.id).toEqual({ok:false,field:'engine'})"],
];
const envelopePins={
 'missing engine metadata fails the contract':"expect(autoVerdict({autoApprove:level!=='ask',fullAccess:level==='full'},'Edit','Edit notes',{fullAccessOrigin:'owner',call})).toMatchObject({approve:null,source:'unread-call'})",
 'frozen BASE calls without engine metadata':"expect(actual,row.id).toEqual({approve:null,source:'unread-call',rule:'the call does not carry what this tool needs (engine)'})",
};

try {
 for(const directory of ['server','shared','scripts','electron','src','cloudflare'])
  cpSync(join(source,directory),join(root,directory),{recursive:true,filter:path=>!['node_modules','dist'].includes(basename(path))});
 for(const name of readdirSync(source))if(/^(package.json|pnpm-lock.yaml|pnpm-workspace.yaml|tsconfig.*json|vite.config.ts)$/.test(name))
  cpSync(join(source,name),join(root,name));
 symlinkSync(join(source,'node_modules'),join(root,'node_modules'),'dir');
 const implementation='server/decision/implementation.ts';
 const mutants=[
  {name:'restore-native-overflow-bypass',path:implementation,before:'const input=projected.toolCall?.input??{};',after:"if(raw&&(ownerEligible(a)||extractInspectedOperation(raw).kind==='operation'))incomplete=false; const input=projected.toolCall?.input??{};",ids:['H1 exact Pi edit projection at ask','H1 exact Pi edit projection at auto','H1 exact Pi edit projection at full','H1 a downgrade before registration',...['ask','auto','full'].map(level=>'H1 native content hashing at '+level),...['path','oldText','filePaths','localHold','toolEngine'].map(f=>'H1 losing '+f+' alone')]},
  {name:'overflow-complete-small-edit',path:implementation,before:'const input=projected.toolCall?.input??{};',after:'if(!ownerEligible(a))incomplete=true; const input=projected.toolCall?.input??{};',ids:['H1 a complete small Pi edit']},
  {name:'apply-overflow-refusal-to-no-limits',path:implementation,before:"else if((e.fault==='identity'||e.fault==='overflow')&&!owner(e))",after:"else if(e.fault==='identity'||e.fault==='overflow'||owner(e)&&e.registration.snapshot?.tool==='Edit')",ids:['H1 No limits runs the exact oversized protected Pi edit']},
  {name:'scan-projected-wipe-input',path:implementation,before:'?captureWipeInput(event):undefined;',after:'?captureWipeInput(boundedProjection(event)):undefined;',ids:['H1 No limits checks a native wipe operand beyond']},
  // MAIN RULING 1114-PI-FLOOR-FOLLOWS-AUTHORITY: capacity keeps wipe fields; size alone runs.
  {name:'allow-uncaptured-wipe-input',path:'server/decision/wipe-input.ts',before:'}catch{return captureWipeFields(value);}',after:'}catch{return freeze({} as T);}',ids:['H1 the same oversized capture path retains a real home wipe']},
  {name:'reject-ordinary-oversized-wipe-fields',path:'server/decision/wipe-input.ts',before:'}catch{return captureWipeFields(value);}',after:'}catch{return null;}',ids:['H1 No limits runs the oversized ordinary edit']},
  {name:'skip-driver-envelope-contract',path:'server/drivers/contracts.ts',before:'if (!engine && (!call || !Object.hasOwn(call, "engine"))) return OK;',after:'if (!engine) return {ok:true};',ids:['H1 missing engine metadata fails the contract and ask','H1 missing engine metadata fails the contract and full','H1 frozen BASE calls without engine metadata retain explicit refusal assertions']},
  {name:'skip-missing-engine-contract',path:'server/drivers/contracts.ts',before:'if (!engine) return bad("engine");',after:'if (!engine) return OK;',ids:['H1 missing engine metadata fails the contract and ask','H1 missing engine metadata fails the contract and full','H1 missing engine metadata cannot validate an absent or partial call','H1 frozen BASE calls without engine metadata retain explicit refusal assertions']},
 ];
 const covered=new Set();
 const controlPath=join(out,'control.json');
 const control=spawnSync(process.execPath,[...args,'--reporter=json',`--outputFile=${controlPath}`],{cwd:root,encoding:'utf8',timeout:180_000,maxBuffer:20*1024*1024});
 writeFileSync(join(out,'control.log'),(control.stdout??'')+(control.stderr??''));
 if(control.error||control.status!==0)throw Error('control failed',{cause:control.error});
 const report=JSON.parse(readFileSync(controlPath,'utf8'));
 const controlIds=report.testResults.flatMap(file=>file.assertionResults.filter(test=>test.status==='passed').map(test=>test.fullName));
 if(!controlIds.length)throw Error('control ran no cases');
 for(const m of mutants) {
  const path=join(root,m.path),original=readFileSync(path,'utf8');
  if(original.split(m.before).length!==2)throw Error('mutation anchor must match once: '+m.name);
  for(const [number,[title,pin]] of pins.entries()) {
   const cases=m.ids.filter(id=>id.includes(title));
   if(!cases.length)continue;
   const assertion=m.name==='skip-driver-envelope-contract'?envelopePins[title]:pin;
   const name=m.name+'-'+number;
   const result=await verifyDecisionMutant({id:name,cwd:root,dir:out,args:[...args,'-t',cases.join('|')],file,assertions:[assertion],
    mutate:()=>writeFileSync(path,original.replace(m.before,m.after)),restore:()=>writeFileSync(path,original),timeout:180_000,maxBuffer:20*1024*1024});
   const failures=result.red.details?.tests.filter(test=>test.state==='failed')??[];
   const missed=cases.filter(id=>!failures.some(test=>test.id.includes(id)));
   if(result.killed)for(const test of failures)covered.add(test.id);
   results.push({name,status:result.exit,killed:result.killed&&missed.length===0,missed});
   console.log(JSON.stringify(result));
  }
 }
 const uncovered=controlIds.filter(id=>!covered.has(id));
 writeFileSync(join(out,'results.json'),JSON.stringify(results,null,2)+'\n');
 writeFileSync(join(out,'coverage.json'),JSON.stringify({tests:controlIds.length,mutants:mutants.length,uncovered},null,2)+'\n');
 if(uncovered.length||results.some(row=>!row.killed))throw Error('Uncertified mutations or regression cases: '+uncovered.join(', '));
} finally {
 if(!root.startsWith(join(tmpdir(),'w1sec-mutants-')))throw Error('unexpected cleanup root');
 rmSync(root,{recursive:true,force:true});
}
console.log(JSON.stringify(results.map(({name,exit,killed})=>({name,exit,killed}))));
