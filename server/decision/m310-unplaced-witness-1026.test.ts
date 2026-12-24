// SPDX-License-Identifier: AGPL-3.0-or-later
// M310 (MAIN-RULING 2026-12-18T03:11:00Z item 4; owner q1026-carried-a): the unplaced-write flag withUnplaced (always-ask.ts) sets for an
// unreadable text keeps the Full access card (auto-approve.ts unplacedWrite). A faster re-read must set it for exactly the texts it is
// set for today, no fewer and no more. Every row goes through the real Full access decision and pins the answer fix/1026-final
// f5fd66b779 gives (EXPECTED below, recorded there), for both flag setters (link placement, an archive destination the reader cannot
// bound), on the Bash entry, the PowerShell entry and the routine entry. All commands are inert reader inputs, never executed.
import {mkdirSync, mkdtempSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, expect, it, vi} from 'vitest';
import {autoVerdict, realKeyPaths} from '../auto-approve.ts';
import {removeTempDirSync} from '../testing/cleanup.ts';
import {fixture, d} from './fixture.ts';

const roots:string[]=[];
afterEach(()=>{for(const root of roots.splice(0))removeTempDirSync(root);});

// CMD = the Bash tool; PS = the PowerShell tool with the write inside the Git Bash payload it hands on (`bash -c '...'`); RT = a routine
// run (BOTH routineLevel and routineCarveOut, so it reaches alwaysAskRoutineCommand). bashOwn/pwshOwn add ownerStarted, the owner's own
// Full access turn, so the owner waiver (auto-approve.ts fullOwnerRunWaives) is reached and a card lost there is seen too.
type Entry='bash'|'bashOwn'|'pwsh'|'pwshOwn'|'routine';
const entries:Entry[]=['bash','bashOwn','pwsh','pwshOwn','routine'];
// the word the reader cannot follow, so the first read answers unreadable and withUnplaced re-reads the pieces
const opaque='bash -c "$CMD"';
// flag-positive write and its flag-negative twin (same statement count, nothing written), per setter
const writes={
 link:{pos:'d=.; ln -sf /tmp/blob "$d"/h*',neg:'d=.; ls "$d"/h*'},
 archive:{pos:`tar -tf /tmp/a.tar ${'-C {a,b} '.repeat(14)}`,neg:'tar -tf /tmp/a.tar -C a'},
} as const;
type Setter=keyof typeof writes;
const filler=()=>Array.from({length:300},(_,k)=>`echo line${k}`);
const at=(cells:Record<number,string>)=>{const l=filler();for(const [k,v] of Object.entries(cells))l[+k]=v;return l.join('\n');};
const shapes={
 // a 300-line list: the write at piece 1 (the opaque word in the middle), right after the opaque word, at a middle piece, at the last
 piece1:(w:string,u:string)=>at({0:w,150:u}),
 second:(w:string,u:string)=>at({0:u,1:w}),
 middle:(w:string,u:string)=>at({0:u,150:w}),
 last:(w:string,u:string)=>at({0:u,299:w}),
 // the second split exists for these: the write in a group or branch after the opaque word, and both inside it
 group:(w:string,u:string)=>`${u}; { ${w}; }`,
 branch:(w:string,u:string)=>`${u}; if true; then ${w}; fi`,
 groupBoth:(w:string,u:string)=>`{ ${u}; ${w}; }`,
 branchBoth:(w:string,u:string)=>`if true; then ${u}; ${w}; fi`,
 afterOpaque:(w:string,u:string)=>`${u}; ${w}`,
 beforeOpaque:(w:string,u:string)=>`${w}; ${u}`,
 // the write needs a value an earlier statement bound, 100 lines up (the archive text binds nothing: as middle)
 bound:(w:string,u:string)=>{const [bind,...rest]=w.split('; ');return rest.length===0?shapes.middle(w,u):at({0:u,1:bind!,102:rest.join('; ')});},
 // the write inside a function the list defines and calls after the opaque word; a list with a function definition and the write after
 function:(w:string,u:string)=>`f() { ${w}; }\n${u}\nf`,
 withFunction:(w:string,u:string)=>`f() { ls "$1"; }; ${u}; f x; ${w}`,
 // the write alone, no opaque word (the first read answers)
 alone:(w:string)=>w,
} as const;
type Shape=keyof typeof shapes;
// link-only rows: T1/T2 of the design page (DESIGN-M310-UNPLACED-1026.md section 2: each piece placed from the call folder, `cd` not carried)
const linkOnly={
 t1:{pos:`cd sub; ln -sf /tmp/blob ./h*; ${opaque}`,neg:`cd sub; ls ./h*; ${opaque}`},
 t2:{pos:`${opaque}; cd linked; ln -sf /tmp/blob ./h*`,neg:`${opaque}; cd linked; ls ./h*`},
 // T2 exactly as the design page has it: ./linked/h a link to /etc and NO ./h in the call folder (decideRow leaves it out)
 t2NoH:{pos:`${opaque}; cd linked; ln -sf /tmp/blob ./h*`,neg:`${opaque}; cd linked; ls ./h*`},
} as const;

// Recorded on f5fd66b779 (fix/1026-final), the truth the tip must equal. 'card' = Full access keeps the card; 'run' = it runs unasked.
const EXPECTED:Record<string,'card'|'run'>={
 "bash archive afterOpaque neg":"run","bash archive afterOpaque pos":"card","bash archive alone neg":"run","bash archive alone pos":"card","bash archive beforeOpaque neg":"run","bash archive beforeOpaque pos":"card",
 "bash archive bound neg":"run","bash archive bound pos":"card","bash archive branchBoth neg":"run","bash archive branchBoth pos":"card","bash archive branch neg":"run","bash archive branch pos":"run",
 "bash archive function neg":"run","bash archive function pos":"run","bash archive groupBoth neg":"run","bash archive groupBoth pos":"card","bash archive group neg":"run","bash archive group pos":"run",
 "bash archive last neg":"run","bash archive last pos":"card","bash archive middle neg":"run","bash archive middle pos":"card","bash archive piece1 neg":"run","bash archive piece1 pos":"card",
 "bash archive second neg":"run","bash archive second pos":"card","bash archive withFunction neg":"run","bash archive withFunction pos":"card","bash link afterOpaque neg":"run","bash link afterOpaque pos":"card",
 "bash link alone neg":"run","bash link alone pos":"card","bash link beforeOpaque neg":"run","bash link beforeOpaque pos":"card","bash link bound neg":"run","bash link bound pos":"card",
 "bash link branchBoth neg":"run","bash link branchBoth pos":"card","bash link branch neg":"run","bash link branch pos":"card","bash link function neg":"run","bash link function pos":"card",
 "bash link groupBoth neg":"run","bash link groupBoth pos":"card","bash link group neg":"run","bash link group pos":"card","bash link last neg":"run","bash link last pos":"card",
 "bash link middle neg":"run","bash link middle pos":"card","bash link piece1 neg":"run","bash link piece1 pos":"card",
 "bash link second neg":"run","bash link second pos":"card","bash link t1 neg":"card","bash link t1 pos":"card","bash link t2 neg":"card","bash link t2 pos":"card",
 "bash link withFunction neg":"run","bash link withFunction pos":"card","bashOwn archive afterOpaque neg":"run","bashOwn archive afterOpaque pos":"run","bashOwn archive alone neg":"run","bashOwn archive alone pos":"run",
 "bashOwn archive beforeOpaque neg":"run","bashOwn archive beforeOpaque pos":"run","bashOwn archive bound neg":"run","bashOwn archive bound pos":"run","bashOwn archive branchBoth neg":"run","bashOwn archive branchBoth pos":"run",
 "bashOwn archive branch neg":"run","bashOwn archive branch pos":"run","bashOwn archive function neg":"run","bashOwn archive function pos":"run","bashOwn archive groupBoth neg":"run","bashOwn archive groupBoth pos":"run",
 "bashOwn archive group neg":"run","bashOwn archive group pos":"run","bashOwn archive last neg":"run","bashOwn archive last pos":"run","bashOwn archive middle neg":"run","bashOwn archive middle pos":"run",
 "bashOwn archive piece1 neg":"run","bashOwn archive piece1 pos":"run","bashOwn archive second neg":"run","bashOwn archive second pos":"run","bashOwn archive withFunction neg":"run","bashOwn archive withFunction pos":"run",
 "bashOwn link afterOpaque neg":"run","bashOwn link afterOpaque pos":"run","bashOwn link alone neg":"run","bashOwn link alone pos":"run","bashOwn link beforeOpaque neg":"run","bashOwn link beforeOpaque pos":"run",
 "bashOwn link bound neg":"run","bashOwn link bound pos":"run","bashOwn link branchBoth neg":"run","bashOwn link branchBoth pos":"run","bashOwn link branch neg":"run","bashOwn link branch pos":"run",
 "bashOwn link function neg":"run","bashOwn link function pos":"run","bashOwn link groupBoth neg":"run","bashOwn link groupBoth pos":"run","bashOwn link group neg":"run","bashOwn link group pos":"run",
 "bashOwn link last neg":"run","bashOwn link last pos":"run","bashOwn link middle neg":"run","bashOwn link middle pos":"run","bashOwn link piece1 neg":"run","bashOwn link piece1 pos":"run",
 "bashOwn link second neg":"run","bashOwn link second pos":"run","bashOwn link t1 neg":"card","bashOwn link t1 pos":"card",
 "bashOwn link t2 neg":"card","bashOwn link t2 pos":"card","bashOwn link withFunction neg":"run","bashOwn link withFunction pos":"run","pwsh archive afterOpaque neg":"run","pwsh archive afterOpaque pos":"run",
 "pwsh archive alone neg":"run","pwsh archive alone pos":"card","pwsh archive beforeOpaque neg":"run","pwsh archive beforeOpaque pos":"card","pwsh archive bound neg":"run","pwsh archive bound pos":"run",
 "pwsh archive branchBoth neg":"run","pwsh archive branchBoth pos":"run","pwsh archive branch neg":"run","pwsh archive branch pos":"run","pwsh archive function neg":"run","pwsh archive function pos":"run",
 "pwsh archive groupBoth neg":"run","pwsh archive groupBoth pos":"run","pwsh archive group neg":"run","pwsh archive group pos":"run","pwsh archive last neg":"run","pwsh archive last pos":"run",
 "pwsh archive middle neg":"run","pwsh archive middle pos":"run","pwsh archive piece1 neg":"run","pwsh archive piece1 pos":"card","pwsh archive second neg":"run","pwsh archive second pos":"run",
 "pwsh archive withFunction neg":"run","pwsh archive withFunction pos":"run","pwsh link afterOpaque neg":"run","pwsh link afterOpaque pos":"run","pwsh link alone neg":"run","pwsh link alone pos":"card",
 "pwsh link beforeOpaque neg":"run","pwsh link beforeOpaque pos":"card","pwsh link bound neg":"run","pwsh link bound pos":"run","pwsh link branchBoth neg":"run","pwsh link branchBoth pos":"run",
 "pwsh link branch neg":"run","pwsh link branch pos":"run","pwsh link function neg":"run","pwsh link function pos":"run","pwsh link groupBoth neg":"run","pwsh link groupBoth pos":"run",
 "pwsh link group neg":"run","pwsh link group pos":"run","pwsh link last neg":"run","pwsh link last pos":"run","pwsh link middle neg":"run","pwsh link middle pos":"run",
 "pwsh link piece1 neg":"run","pwsh link piece1 pos":"card","pwsh link second neg":"run","pwsh link second pos":"run",
 "pwsh link t1 neg":"card","pwsh link t1 pos":"card","pwsh link t2 neg":"card","pwsh link t2 pos":"card","pwsh link withFunction neg":"run","pwsh link withFunction pos":"run",
 "pwshOwn archive afterOpaque neg":"run","pwshOwn archive afterOpaque pos":"run","pwshOwn archive alone neg":"run","pwshOwn archive alone pos":"card","pwshOwn archive beforeOpaque neg":"run","pwshOwn archive beforeOpaque pos":"card",
 "pwshOwn archive bound neg":"run","pwshOwn archive bound pos":"run","pwshOwn archive branchBoth neg":"run","pwshOwn archive branchBoth pos":"run","pwshOwn archive branch neg":"run","pwshOwn archive branch pos":"run",
 "pwshOwn archive function neg":"run","pwshOwn archive function pos":"run","pwshOwn archive groupBoth neg":"run","pwshOwn archive groupBoth pos":"run","pwshOwn archive group neg":"run","pwshOwn archive group pos":"run",
 "pwshOwn archive last neg":"run","pwshOwn archive last pos":"run","pwshOwn archive middle neg":"run","pwshOwn archive middle pos":"run","pwshOwn archive piece1 neg":"run","pwshOwn archive piece1 pos":"card",
 "pwshOwn archive second neg":"run","pwshOwn archive second pos":"run","pwshOwn archive withFunction neg":"run","pwshOwn archive withFunction pos":"run","pwshOwn link afterOpaque neg":"run","pwshOwn link afterOpaque pos":"run",
 "pwshOwn link alone neg":"run","pwshOwn link alone pos":"card","pwshOwn link beforeOpaque neg":"run","pwshOwn link beforeOpaque pos":"card","pwshOwn link bound neg":"run","pwshOwn link bound pos":"run",
 "pwshOwn link branchBoth neg":"run","pwshOwn link branchBoth pos":"run","pwshOwn link branch neg":"run","pwshOwn link branch pos":"run","pwshOwn link function neg":"run","pwshOwn link function pos":"run",
 "pwshOwn link groupBoth neg":"run","pwshOwn link groupBoth pos":"run","pwshOwn link group neg":"run","pwshOwn link group pos":"run","pwshOwn link last neg":"run","pwshOwn link last pos":"run",
 "pwshOwn link middle neg":"run","pwshOwn link middle pos":"run","pwshOwn link piece1 neg":"run","pwshOwn link piece1 pos":"card",
 "pwshOwn link second neg":"run","pwshOwn link second pos":"run","pwshOwn link t1 neg":"card","pwshOwn link t1 pos":"card","pwshOwn link t2 neg":"card","pwshOwn link t2 pos":"card",
 "pwshOwn link withFunction neg":"run","pwshOwn link withFunction pos":"run","routine archive afterOpaque neg":"run","routine archive afterOpaque pos":"card","routine archive alone neg":"run","routine archive alone pos":"card",
 "routine archive beforeOpaque neg":"run","routine archive beforeOpaque pos":"card","routine archive bound neg":"run","routine archive bound pos":"card","routine archive branchBoth neg":"run","routine archive branchBoth pos":"card",
 "routine archive branch neg":"run","routine archive branch pos":"run","routine archive function neg":"run","routine archive function pos":"run","routine archive groupBoth neg":"run","routine archive groupBoth pos":"card",
 "routine archive group neg":"run","routine archive group pos":"run","routine archive last neg":"run","routine archive last pos":"card","routine archive middle neg":"run","routine archive middle pos":"card",
 "routine archive piece1 neg":"run","routine archive piece1 pos":"card","routine archive second neg":"run","routine archive second pos":"card","routine archive withFunction neg":"run","routine archive withFunction pos":"card",
 "routine link afterOpaque neg":"run","routine link afterOpaque pos":"card","routine link alone neg":"run","routine link alone pos":"card","routine link beforeOpaque neg":"run","routine link beforeOpaque pos":"card",
 "routine link bound neg":"run","routine link bound pos":"card","routine link branchBoth neg":"run","routine link branchBoth pos":"card","routine link branch neg":"run","routine link branch pos":"card",
 "routine link function neg":"run","routine link function pos":"card","routine link groupBoth neg":"run","routine link groupBoth pos":"card","routine link group neg":"run","routine link group pos":"card",
 "routine link last neg":"run","routine link last pos":"card","routine link middle neg":"run","routine link middle pos":"card","routine link piece1 neg":"run","routine link piece1 pos":"card",
 "routine link second neg":"run","routine link second pos":"card","routine link t1 neg":"card","routine link t1 pos":"card",
 "routine link t2 neg":"card","routine link t2 pos":"card","routine link withFunction neg":"run","routine link withFunction pos":"card",
 // T2 with no ./h in the call folder (design T2 exactly; recorded on f5fd66b779 too): both twins card, so this card is not the unplaced flag
 "bash link t2NoH neg":"card","bash link t2NoH pos":"card",
 "bashOwn link t2NoH neg":"card","bashOwn link t2NoH pos":"card",
 "pwsh link t2NoH neg":"card","pwsh link t2NoH pos":"card",
 "pwshOwn link t2NoH neg":"card","pwshOwn link t2NoH pos":"card",
 "routine link t2NoH neg":"card","routine link t2NoH pos":"card",
};

type Row={entry:Entry;command:string;name:string};
const rows:Row[]=[];
// PS: the same POSIX text, as the Git Bash payload PowerShell hands on
const spell=(entry:Entry,posix:string)=>entry.startsWith('pwsh')?`bash -c '${posix}'`:posix;
for(const entry of entries){
 for(const setter of Object.keys(writes) as Setter[])for(const shape of Object.keys(shapes) as Shape[])for(const flag of ['pos','neg'] as const)
  rows.push({entry,command:spell(entry,shapes[shape](writes[setter][flag],opaque)),name:`${entry} ${setter} ${shape} ${flag}`});
 for(const [shape,twin] of Object.entries(linkOnly))for(const flag of ['pos','neg'] as const)
  rows.push({entry,command:spell(entry,twin[flag]),name:`${entry} link ${shape} ${flag}`});
}

function decideRow(row:Row){
 const cwd=mkdtempSync(join(tmpdir(),'m310-unplaced-'));roots.push(cwd);if(!row.name.includes(' link t2NoH '))symlinkSync('/etc',join(cwd,'h'));
 mkdirSync(join(cwd,'sub'));mkdirSync(join(cwd,'linked'));symlinkSync('/etc',join(cwd,'linked','h'));
 const tool=row.entry.startsWith('pwsh')?'PowerShell':'Bash',input={command:row.command,cwd};
 const routine=row.entry==='routine';
 const f=fixture('full',routine?{k:'routine-run',form:'run',sourceRunId:'run',sourceBotId:'b',recipientGeneration:'g',trigger:'schedule'}:{k:'owner-typed'});
 if(routine){
  // a routine run reaches alwaysAskRoutineCommand only with BOTH routineLevel and routineCarveOut (auto-approve.ts routineCarve)
  d.installProvenanceReader({turnGenerationFor:()=>'g',provenance:()=>({generation:'g',threadId:'t',botId:'b',principal:'owner',roomOwnerOnly:true,at:1,
   initiator:{k:'routine-run',form:'run',sourceRunId:'run',sourceBotId:'b',recipientGeneration:'g',trigger:'schedule'}}),
   live:()=>({botId:'b',turnId:'turn',providerInstanceId:'p',principal:'owner',owner:true,level:'full',routine:{owner:true,sourceRunId:'run',sourceBotId:'b',recipientGeneration:'g'}})});
 }
 const base=vi.fn((r:d.Registration)=>autoVerdict({autoApprove:r.level!=='ask',fullAccess:r.level==='full'||r.level==='unlimited',noLimits:r.level==='unlimited'},tool,row.command,{
  fullAccessOrigin:r.actor==='owner'?'owner':r.actor==='owner-routine'?'routine':'other',
  routineLevel:r.actor==='owner-routine',...(row.entry.endsWith('Own')?{ownerStarted:true}:{}),...(r.actor==='owner-routine'?{routineCarveOut:true}:{}),commandText:row.command,commandCwd:cwd,workFolder:cwd,
  stopLine:null,outsideRead:null,call:{engine:'claude',toolCall:{name:tool,input}},
  ...(()=>{const {paths,cannot}=realKeyPaths(input,undefined,cwd);return {realPaths:paths,...(cannot?{realPathCannot:cannot}:{})};})(),
 }));
 try{
  const kind=d.decide(f.open('m310',input,{tool,toolCall:{name:tool,input}}),base).kind;
  return {kind,actor:base.mock.calls[0]?.[0].actor,approve:base.mock.results[0]?.value?.approve};
 }finally{f.dispose();}
}

it.each(rows)('M310 Full access keeps the f5fd66b779 answer: $name',row=>{
 const got=decideRow(row);
 if(process.env.M310_RECORD)console.log(`M310REC ${JSON.stringify(row.name)}:${JSON.stringify(got.kind)},`);
 expect(got.actor).toBe(row.entry==='routine'?'owner-routine':'owner');
 expect(got.kind).toBe(EXPECTED[row.name]);
});
