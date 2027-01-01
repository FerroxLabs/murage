// SPDX-License-Identifier: AGPL-3.0-or-later
import {posix,win32} from 'node:path';
import type {ShellState,Word,WordPart,Value,Script,Redirect,SimpleCommand} from './types.ts';
import {maySet,pairs,BUDGET,asValue,literalSet,fromValue} from './may.ts';
import {known,opaque} from './types.ts';
import {unsetPolicy} from './process.ts';
import {globValue} from './glob.ts';
export class ExpansionAbort extends Error {}
export function assignEnv(st:Pick<ShellState,'env'|'vars'>,name:string,value:string|undefined):void {st.env.delete(name);st.env.set(name,value);st.vars?.set(name,maySet(value===undefined||value==='\0opaque'?[]:[value],value==='\0opaque',value));}
export function lookup(st:ShellState,name:string):string|undefined {
 if(st.dialect==='sh')return st.env.get(name);
 if(name.toLowerCase()==='pwd')return st.cwd.k==='known'?st.cwd.s:undefined;
 if(name.toLowerCase()==='true')return 'true';if(name.toLowerCase()==='false')return 'false';
 const key=[...st.env.keys()].reverse().find(key=>key.toLowerCase()===name.toLowerCase());if(key!==undefined)return st.env.get(key);
 // S2 (closer): HOMEDRIVE/HOMEPATH/USERPROFILE name the home even when the host environment omits them.
 const windowsHome=/^([a-z]:)([\\/].*)$/i.exec(st.home??''),lower=name.toLowerCase();
 if(windowsHome&&lower==='homedrive')return windowsHome[1];if(windowsHome&&lower==='homepath')return windowsHome[2];if(windowsHome&&lower==='userprofile')return st.home;
 // WIPE-NARROW known names: the system drive and the Windows folder card as their folders do, even when the host environment omits them
 const systemDrive=windowsHome?.[1]??st.drive??'C:';if(lower==='systemdrive')return systemDrive;if(lower==='systemroot'||lower==='windir')return systemDrive+'\\Windows';
 if(lower==='programfiles'||lower==='programdata'){
  const drive=[...st.env.keys()].reverse().find(key=>key.toLowerCase()==='systemdrive');
  return (drive===undefined?'C:':st.env.get(drive))+(lower==='programfiles'?'\\Program Files':'\\ProgramData');
 }
 return undefined;
}
// The profile drive is still a possible reading when the engine omits its Windows environment.
export function systemDrives(env:Iterable<[string,string|undefined]>) {
 const drives=new Set(['C:']);
 for(const [name,value] of env)if(/^(systemdrive|systemroot|windir)$/i.test(name)&&value&&/^[a-z]:(?:[\\/]|$)/i.test(value))drives.add(value.slice(0,2).toUpperCase());
 return drives;
}
function parameterValues(st:ShellState,name:string) {
 const value=lookup(st,name),lower=name.toLowerCase();
 if(st.dialect==='sh'||!/^(systemdrive|systemroot|windir)$/.test(lower)||[...st.env.keys()].some(key=>key.toLowerCase()===lower))return [value];
 const suffix=lower==='systemdrive'?'':'\\Windows';
 return [...new Set([value,...[...systemDrives(st.env)].map(drive=>drive+suffix)])];
}
const globRegex=(pattern:string)=>new RegExp('^'+pattern.replace(/[.+^${}()|[\]\\]/g,'\\$&').replaceAll('*','.*').replaceAll('?','.')+'$');
function trimPattern(value:string,pattern:string,op:string):string {
 const regex=globRegex(pattern),front=op.startsWith('#'),long=op.length===2;
 const lengths=Array.from({length:value.length+1},(_,i)=>i);if(long)lengths.reverse();
 for(const n of lengths)if(regex.test(front?value.slice(0,n):value.slice(value.length-n)))return front?value.slice(n):value.slice(0,value.length-n);
 return value;
}
const alternatives=(value:Value):Value[]=>value.k==='known'&&value.candidates&&value.candidates.length>1?[...value.candidates.map(s=>known(s)),...(value.mayOpaque?[opaque('positional')]:[])]:[value];
/** Every list the positional parameters may hold, one alternative per slot (bounded as pairs() bounds a product). */
const positionalLists=(values:Value[]):Value[][]=>{let overflow=false;const lists=values.reduce<Value[][]>((lists,value)=>{const choices=alternatives(value);overflow ||=lists.length*choices.length>BUDGET;return pairs(lists,choices).map(([list,v])=>[...list,v]);},[[]]);return overflow?[...lists,[opaque('positional-product')]]:lists;};
function parameter(p:Extract<WordPart,{k:'var'}>,st:ShellState):Value[] {
 if(p.delayed&&!st.proc?.delayed)return [known('!'+p.name+'!')];
 const position=st.positional??[];
 if(p.name==='#')return [known(String(Math.max(0,position.length-1)))];
 // A positional parameter that may hold several values yields each of them, as a variable does.
 if(/^\d+$/.test(p.name))return alternatives(position[Number(p.name)]??known(''));
 if(p.name==='@'||p.name==='*')return position.slice(1);
 const array=/^(\w+)\[(@|\*|\d+)\]$/.exec(p.name);
 if(array){const items=st.arrays?.get(array[1]!)??[];return array[2]==='@'?items:array[2]==='*'?[known(items.map(v=>v.k==='known'?v.s:'').join((lookup(st,'IFS')??' ')[0]??''))]:[items[Number(array[2])]??known('')];}
 if(p.op==='other')return [opaque('parameter-operator')];
 if(p.name.startsWith('for:'))return [opaque('for-variable')];
 const candidates=st.vars?.get(p.name)??(st.dialect!=='sh'?[...st.vars??[]].find(([name])=>name.toLowerCase()===p.name.toLowerCase())?.[1]:undefined),found=candidates?.values.length?candidates.values:candidates?.opaque?['\0opaque']:parameterValues(st,p.name);
 // A value the parent process did not export may be unset here. Under nounset that reading aborts and has no effects, so it is dropped.
 const policy=unsetPolicy(st),maybe:(string|undefined)[]=candidates?.maybeUnset?[...found.filter(value=>value!==undefined),undefined]:found,values=policy==='abort'&&!p.op&&maybe.length>1?maybe.filter(value=>value!==undefined):maybe;
 // MAIN RULING 2026-11-17T09:59Z: an alternative that aborts the expansion is dropped; the others are still read.
 const read=(value:string|undefined):Value=>{
  if(value==='\0opaque')return opaque('variable');const unset=value===undefined||(p.op?.startsWith(':')&&value==='');
  if((p.op===':?'||p.op==='?')&&unset)throw new ExpansionAbort();
  const arg=()=>p.arg?expandWord(p.arg,st):known('');
  if([':-','-',':=','='].includes(p.op??'')&&unset){const fallback=arg();if(p.op===':='||p.op==='=')assignEnv(st,p.name,fallback.k==='known'?fallback.s:'\0opaque');return fallback;}
  if(p.op===':+'||p.op==='+')return unset?known(''):arg();
  if(p.op==='length')return known(String((value??'').length));
  if(['#','##','%','%%'].includes(p.op??'')){const pattern=arg();return pattern.k==='known'?known(trimPattern(value??'',pattern.s,p.op!)):pattern;}
  if(p.op===':'){const spec=p.arg?.raw??'',m=/^\s*(-?\d+)(?::(-?\d+))?$/.exec(spec);if(!m)return opaque('substring');const s=value??'',start=Number(m[1])<0?Math.max(0,s.length+Number(m[1])):Number(m[1]);return known(s.slice(start,m[2]===undefined?undefined:Number(m[2])<0?s.length+Number(m[2]):start+Number(m[2])));}
  if(value===undefined&&policy==='abort'&&!p.op&&/^[A-Za-z_]\w*$/.test(p.name))throw new ExpansionAbort();
  return known(value??'');
 };
 const results:Value[]=[];for(const value of values){try{results.push(read(value));}catch(error){if(!(error instanceof ExpansionAbort))throw error;}}
 if(!results.length&&values.length)throw new ExpansionAbort();
 return results;
}
/** The stream a redirect replaces: its fd, else 0 for `<...` and 1 for `>...`/`&>...`; the operator does not decide (`1<>f`,
 * `0>f`; ASTRA :25192). */
export const redirectFd=(r:Redirect):number=>r.fd??(r.op.startsWith('<')?0:1);
/** What each fd holds after a command's redirects, read in order: the pipe ('in' on fd 0, 'out' on fd 1), a here-document
 * or here-string, or 'other'. A dup copies a stream, so a dup of a stream onto itself (`>&1`) or back from a saved copy
 * (`3>&1 1<&3`, `3<&0 <<<x 0<&3`; ASTRA on ac1ba86404 and 184d0f5e64) keeps what it copied, and a move (`0<&3-`) also
 * closes its source; a file or a close (`>&-`) is 'other', and a dup from an fd the walk does not track (`{v}<&0 0<&$v`,
 * `0<&$FD`, an fd an earlier `exec` opened) is 'unknown'. A named fd (`{v}<&0`, sh.ts fd -1) gets a fresh fd the walk cannot know,
 * and any copy, overwrite or eval may carry its number into another variable (ASTRA on c13913d341), so once one exists on this command
 * or an earlier one (st.namedFds, filled by walk even when the command is skipped; v itself is never rewritten: ASTRA on 7ac21e3a82 and
 * 50c4651de1) a dup through any expansion is 'named': it may be the pipe, and pipeKept and ambiguousStdin read it as such (fail closed).
 * The same stand-in covers a literal dup from an fd this command did not set once a named fd or an earlier `exec` redirect exists
 * (`exec {v}<&0; ... cat 0<&10`, `exec 3<<<x; ... cat 0<&3`; MAIN-RULING :26415 (1)): it may be the pipe. With neither, it stays
 * 'unknown' (a bare `cat 0<&3` keeps no card).
 * An enclosing group's redirects come first (sh.ts:26). */
/** Whether a dup target may hold a named fd's number: any expansion, once any named fd exists. */
export const namedFdWord=(w:Word,names:ReadonlySet<string>):boolean=>names.size>0&&w.parts.some(p=>p.k!=='lit');
export const fdWalk=(c:SimpleCommand,st:ShellState):Map<number,string|Redirect>=>{const at=new Map<number,string|Redirect>([[0,'in'],[1,'out']]);
 const names=new Set([...st.namedFds??[],...c.redirects.flatMap(r=>r.fdVar?[r.fdVar]:[])]);
 for(const r of c.redirects){const fd=redirectFd(r),dup=r.op==='>&'||r.op==='<&',named=dup&&namedFdWord(r.target,names),to=dup&&!named?expandWord(r.target,st):undefined;const from=to?.k==='known'?/^(\d+)(-?)$/.exec(to.s):null;
  at.set(fd,r.heredoc!==undefined||r.op==='<<<'?r:named?'named':from?at.get(Number(from[1]))??(names.size?'named':'unknown'):to&&!(to.k==='known'&&to.s==='-')?'unknown':'other');if(from?.[2]&&Number(from[1])!==fd)at.set(Number(from[1]),'other');}
 return at;};
/** Whether fd 0 and fd 1 may still be the pipe after a command's redirects (fdWalk; a 'named' dup may be). */
export const pipeKept=(c:SimpleCommand,st:ShellState):{stdin:boolean;stdout:boolean}=>{const at=fdWalk(c,st);return {stdin:at.get(0)==='in'||at.get(0)==='named',stdout:at.get(1)==='out'||at.get(1)==='named'};};
/** The here-document or here-string a command reads as its stdin, which replaces the pipe: the one fd 0 holds after its
 * redirects (fdWalk); none when fd 0 is the pipe again. After a file, a close or an untracked dup the last fd-0 one is kept
 * (fail closed: `cat <<< "rm -rf /" < other.txt` still asks); after an untracked dup every reader takes ambiguousStdin first. */
export const hereRedirect=(c:SimpleCommand,st:ShellState):Redirect|undefined=>{const r=fdWalk(c,st).get(0);
 return typeof r==='object'?r:r==='in'?undefined:c.redirects.filter(r=>(r.heredoc!==undefined||r.op==='<<<')&&redirectFd(r)===0).at(-1);};
/** What a command reads when fd 0 was last duped from an fd the walk does not track ('unknown'): it may be the pipe or any
 * here-document/here-string the command opened, on any fd (`3<<<x 0<&$FD`, `{v}<<<x 0<&$v`), so every one is read (fail closed;
 * r17 review round 2: picking one misses the others). They stay apart (eitherStdin): one joined text lost xargs -d/-0 splits and an
 * opaque or find-entry pipe (r18 review). fd 0 still the pipe with a here on another fd (`cat 3<<<x`; a replaced fd-0 here is not read) reads the same way: Train 4
 * asks there and a card the base raises is never removed (DESIGN-H203-VALUES P3, :26471). Undefined when fd 0 holds a file, a here
 * or a close, or the command opens no here (each reader keeps its own rule: `cat 0<&3` is opaque, pinned h52p :26). */
export const ambiguousStdin=(c:SimpleCommand,st:ShellState,pipe:Value|undefined,read:(r:Redirect)=>Value):Value|undefined=>{
 const held=fdWalk(c,st).get(0),heres=c.redirects.filter(r=>(r.heredoc!==undefined||r.op==='<<<')&&(held!=='in'||redirectFd(r)!==0));
 if(!heres.length||held!=='unknown'&&held!=='named'&&held!=='in')return undefined;
 const all=[...heres.map(read),...streams(pipe)];return all.length===1?all[0]:{...opaque('stdin-either'),entryAlternatives:all};};
/** The streams a stdin value may be: each one of an ambiguousStdin value, else the value itself. */
export const streams=(v:Value|undefined):Value[]=>v?.k==='opaque'&&v.why==='stdin-either'?v.entryAlternatives??[]:v?[v]:[];
/** H203 value side (DESIGN-H203-VALUES-1026 S1, S2): the texts a $(...) of an either stdin may print, each candidate of each known
 * stream with its trailing newlines cut as $(...) cuts them. None for any other value: an unknown value is never a target by itself. */
export const eitherTexts=(v:Value|undefined):string[]=>v?.k==='opaque'&&v.why==='stdin-either'?[...new Set(streams(v).flatMap(s=>s.k==='known'?s.candidates?.length?s.candidates:[s.s]:[]).map(s=>s.replace(/\n+$/,'')).filter(Boolean))]:[];
/** A value that names something. An empty one, or one that starts at a separator (`\\*`, `/Users`), may only be what is left after a variable this
 * check doesn't know (`"$OUT_DIR\\*"`). Git Bash's `/c/Users` and a UNC name do name something. */
const namesPlace=(s:string)=>/^\.\.?(?:[\\/]|$)|[\p{L}\p{N}]/u.test(s)&&!/^[\\/](?![\\/]\w|[a-z][\\/]\w)/i.test(s);
/** The text sh or PowerShell hands a Windows child for a double-quoted word: each variable as its value. A piece with no value to go by gets a
 * name of its own, so it is never a target and the rest is still read. Git Bash on Windows has the system drive's names too, also when the caller's environment
 * leaves them out. */
export const childTexts=(value:Value,word:Word,st:ShellState):string[]=>{let whole=value.k==='known',count=1;
 const parts=word.parts.map(p=>{
  if(p.k==='lit')return p.s;
  if(p.k==='var'&&!p.op&&st.dialect==='sh'&&!st.env.has(p.name)&&/^(?:SYSTEMDRIVE|SYSTEMROOT|WINDIR|PROGRAMFILES|PROGRAMDATA)$/.test(p.name)){
   const choices=parameterValues({...st,dialect:'cmd'},p.name);whole=false;count=Math.max(count,choices.length);return choices;
  }
  const v=expandWord({raw:'',parts:[p]},st);if(v.k==='known'&&(v.candidates??[v.s]).every(namesPlace))return v.s;whole=false;return 'unread-piece';
 });
 if(whole&&value.k==='known')return [value.s];
 return Array.from({length:count},(_,i)=>parts.map(part=>typeof part==='string'?part:part[i]??part[0]).join(''));};
/** Conservative literal-only producers; this never runs a process or reads a file. */
// Item 4(b): ~user names a user home; a server whose own home sits elsewhere (/root, a service dir) still reads it as one.
const otherHome=(home:string,user:string,platform?:NodeJS.Platform)=>{const base=home.replace(/[\\/][^\\/]+$/,'');return (/^(?:\/home|\/Users|[a-z]:[\\/]Users)$/i.test(base)?base:platform==='darwin'?'/Users':platform==='win32'?base:'/home')+'/'+user;};
export function literalOutput(script:Script,st:ShellState):Value {
 if(script.nodes.length!==1||st.depth>16)return opaque('producer');const node=script.nodes[0];if(node?.k!=='cmd')return opaque('producer');
 const child={...st,depth:st.depth+1},args=node.c.words.map(w=>expandWord(w,child));if(args.some(v=>v.k==='opaque'))return opaque('producer');
 // H52p (:26693): a stage of redirects only (`echo 'rm -rf /' | 2> err.txt | sh`) runs the shell's implicit command, cat in zsh
 // (NULLCMD), so it is read as an operand-free cat: its stdin/stdout and here checks below apply. Assignments are not a copy.
 const words=args.map(v=>v.k==='known'?v.s:''),program=words.shift()?.toLowerCase()??(st.dialect==='sh'&&!node.c.assigns.length&&node.c.redirects.length?'cat':undefined);
 if(program==='pwd')return st.cwd;
 if(program==='cat'||program==='tee'||program==='tee-object'){
  if(program==='cat'){const read=(r:Redirect)=>r.heredoc!==undefined?known(r.heredoc+'\n'):expandWord(r.target,child),both=ambiguousStdin(node.c,child,st.stdin,read);
   if(both)return both;const here=hereRedirect(node.c,child);if(here)return read(here);}
  // H52p/H203: cat with only -u, -- or - operands, and tee (any file operands, its known options; PowerShell's
  // Tee-Object too), pass their piped stdin on unchanged (`echo 'rm -rf /' | cat -u | sh`, `... | tee log.txt | sh`).
  // PowerShell has no cat alias off Windows (native cat); on Windows it is Get-Content, read the same way (fail closed).
  // A cat file operand, an unknown option, -InputObject or any stdin/stdout redirect breaks that proof: opaque.
  const kept=pipeKept(node.c,child),io=!kept.stdin||!kept.stdout;
  const end=words.indexOf('--'),passes=program==='cat'?st.dialect!=='cmd'&&words.every((w,j)=>w==='-'||j===end||w==='-u'&&(end<0||j<end))
   :st.dialect==='sh'?words.every((w,j)=>!w.startsWith('-')||w==='-'||j===end||end>=0&&j>end||/^-[aip]+$/.test(w)||/^--(?:append|ignore-interrupts|output-error(?:=.*)?)$/.test(w))
   :st.dialect==='pwsh'&&!words.some((w,j)=>/^-inp/i.test(w)&&(end<0||j<end));
  return passes&&!io?st.stdin??opaque('producer'):opaque('producer');}
 if(program==='ls'&&st.dialect==='sh'&&words.every(w=>/^-[A-Za-z1]+$/.test(w)&&!/[dlR]/.test(w)))return known('.\n');
 if(program==='ls'&&st.dialect==='sh'&&words.some(w=>/^-[A-Za-z]*d[A-Za-z]*$/.test(w)||w==='--directory')){
  // Item 4(h): `ls -d ./*/` and `ls -d */` list the subdirectories only. That empties a home or a disk root, but in a
  // project root it is ordinary cleanup, so the entries carry dirsOnly for the decision table.
  const dirGlob=(j:number)=>/^(?:\.\/)?\*\/$/.test(node.c.words[j+1]?.raw??''),picked=words.map((w,j)=>({w,j})).filter(({w})=>!w.startsWith('-'));
  if(!picked.length)return opaque('producer');
  const listed=known(picked.map(p=>p.w).join('\n')+'\n');
  return picked.some(p=>dirGlob(p.j))?{...listed,entryAlternatives:picked.map(p=>dirGlob(p.j)?{...known('./'),wholeDirGlob:true,dirsOnly:true}:known(p.w))}:listed;}
 // Not in a guessed shell, which adds no question.
 // Windows: Git Bash's cygpath prints the path it was given, and PowerShell's `$($env:NAME)` is that variable.
 if(st.platform==='win32'&&!st.guessed&&st.dialect==='sh'&&program==='cygpath'){const paths=words.filter(w=>!/^-[amuwl]+$|^--(?:windows|unix|mixed|absolute|long-name)$/.test(w));if(paths.length===1&&namesPlace(paths[0]!)&&!paths[0]!.startsWith('-'))return known(paths[0]!);}
 if(st.platform==='win32'&&!st.guessed&&st.dialect==='pwsh'&&node.c.words.length===1&&node.c.words[0]!.parts.length===1&&node.c.words[0]!.parts[0]!.k==='var')return args[0]!;
 if(program==='join-path'&&words.length===2)return known(words[0]!.replace(/[\\/]$/,'')+'/'+words[1]);
 if(['echo','write-output','write'].includes(program??'')){let newline=true,escapes=false;while(words[0]&&/^-[neE]+$/.test(words[0])){const flags=words.shift()!;newline&&!flags.includes('n')||(newline=false);escapes=flags.includes('e');}const output=words.join(' ');return known((escapes?output.replace(/\\([nrt\\])/g,(_,s:string)=>({n:'\n',r:'\r',t:'\t','\\':'\\'}[s]??s)):output)+(newline?'\n':''));}
 if(program==='printf'){
  const format=words.shift()??'';if(/%(?![sb%])|\\(?![nrt0\\])/.test(format))return opaque('printf-format');let i=0,result='';
  do {const before=i;result+=format.replace(/%([sb%])|\\([nrt0\\])/g,(_,code:string,escape:string)=>{if(escape)return {n:'\n',r:'\r',t:'\t','0':'\0','\\':'\\'}[escape]??escape;if(code==='%')return '%';const value=words[i++]??'';return code==='b'?value.replace(/\\([nrt\\])/g,(_,s:string)=>({n:'\n',r:'\r',t:'\t','\\':'\\'}[s]??s)):value;});if(i===before)break;}while(i<words.length);
  return known(result);
 }
 return opaque('producer');
}
function braceWords(w:Word):Word[] {
 const saved:WordPart[]=[],template=w.parts.map(part=>(part.k==='lit'&&!part.quoted||part.k==='glob')?part.s:'\u0001'+(saved.push(part)-1)+'\u0002').join('');
 const queue=[template],results:string[]=[],literals=new Set<string>();let changed=false,overflow=false;
 while(queue.length){const source=queue.pop()!,match=/\{([^{}]+)\}/.exec(source);if(!match){results.push(source);continue;}
  let choices=match[1]!.split(',');if(choices.length===1){const range=/^(-?\d+)\.\.(-?\d+)$/.exec(match[1]!);if(!range){results.push(source);continue;}const a=Number(range[1]),b=Number(range[2]);
   // A long numeric range is represented by its two endpoints.
   choices=Math.abs(b-a)>63?[String(a),String(b)]:Array.from({length:Math.abs(b-a)+1},(_,i)=>String(a+(b<a?-i:i)));}
  else for(const choice of choices)literals.add(choice);
  changed=true;
  // Comma alternatives are a literal list and are all kept. Past the enumeration budget for their products the
  // remaining groups take their first choice, and every alternative is also read on its own (below).
  if(overflow||choices.length+queue.length+results.length>BUDGET){overflow=true;queue.push(source.replace(match[0],choices[0]!));continue;}
  for(const choice of choices.reverse())queue.push(source.replace(match[0],choice));
 }
 if(!changed)return [w];
 if(overflow)for(const choice of literals)if(!/[\u0001{}]/.test(choice))results.push(choice);
 return results.map(source=>{const parts:WordPart[]=[];let at=0;for(const marker of source.matchAll(/\u0001(\d+)\u0002/g)){if(marker.index!>at)parts.push({k:'lit',s:source.slice(at,marker.index),quoted:false});parts.push(saved[Number(marker[1])]!);at=marker.index!+marker[0].length;}if(at<source.length)parts.push({k:'lit',s:source.slice(at),quoted:false});return {raw:w.raw,parts};});
}
/** A field is a resolved argv slot, with glob provenance retained until S7. */
export type Field=Value;
export function mergeFields(fields:Field[][]):Field[] {
 if(fields.length===1)return fields[0]!;
 // Same-shaped alternatives carry candidates; differing shapes are retained for S3 variants.
 const max=Math.max(0,...fields.map(f=>f.length));return Array.from({length:max},(_,i)=>{const values=fields.flatMap(f=>f[i]?.k==='known'?f[i].candidates??[f[i].s]:[]);const first=fields.find(f=>f[i]?.k==='known')?.[i]??fields.find(f=>f[i])?.[i]??opaque('variant');return first.k==='known'?{...first,candidates:[...new Set(values)],...(fields.some(f=>f[i]?.k==='opaque'||f[i]?.k==='known'&&f[i].mayOpaque)?{mayOpaque:true}:{})}:first;});
}
/** Every value IFS may hold here; an unset IFS reads as the default separators. */
export const ifsChoices=(st:ShellState):string[]=>{const may=st.vars?.get('IFS');return [...new Set([...(may?.values.length?may.values:[lookup(st,'IFS')??' \t\n']),...(may?.maybeUnset?[' \t\n']:[])])];};
const ifsOf=(st:ShellState):string=>st.ifs??lookup(st,'IFS')??' \t\n';
export function expandWords(w:Word,st:ShellState):Field[] {
 // MAIN RULING 2026-11-17T12:20Z: a join or a split is read once under each separator IFS may hold.
 if(st.ifs===undefined&&st.dialect==='sh'&&w.parts.some(p=>p.k==='var'||p.k==='subst')){const choices=ifsChoices(st);if(choices.length>1)return mergeFields(choices.map(ifs=>expandWords(w,{...st,ifs})));}
 // Keep each set -- list's length and correlations through expansion, including empty lists.
 if(st.positionals&&w.parts.some(p=>p.k==='var'&&/^(?:\d+|[@*#])$/.test(p.name)))return mergeFields(st.positionals.map(positional=>expandWords(w,{...st,positional,positionals:undefined})));
 if(w.parts.length===1&&w.parts[0]?.k==='value')return [w.parts[0].value];
 const sole=w.parts[0];if(w.parts.length===1&&sole?.k==='var'&&(sole.name==='@'||/\[@\]$/.test(sole.name)))return parameter(sole,st);
 // fish: an unquoted word that holds an unset variable expands to zero words.
 if(unsetPolicy(st)==='drop-word'&&w.parts.some(p=>p.k==='var'&&!p.quoted&&!p.op&&/^[A-Za-z_]\w*$/.test(p.name)&&lookup(st,p.name)===undefined&&!st.vars?.has(p.name)))return [];
 // An unread environment variable occupying an entire argv slot may be an
 // option word. Preserve that uncertainty without changing composed empty
 // expansions such as "$unset/" or explicitly assigned/unset shell locals.
 if(w.parts.length===1&&sole?.k==='var'&&!sole.op&&!/^(?:\d+|[#*@])$/.test(sole.name)&&lookup(st,sole.name)===undefined&&!st.vars?.has(sole.name))return [opaque('unresolved-variable')];
 // S2 (closer): `-$f` / `-r$opts` complete a short-option cluster from an unread variable; same uncertainty.
 if(st.dialect==='sh'&&w.parts.length>=2&&w.parts[0]?.k==='lit'&&/^-[A-Za-z]*$/.test(w.parts[0].s)&&w.parts.slice(1).every(p=>p.k==='var'&&!p.op&&!/^(?:\d+|[#*@])$/.test(p.name)&&lookup(st,p.name)===undefined&&!st.vars?.has(p.name)))return [opaque('unresolved-variable')];
 const braces=braceWords(w);if(braces.length!==1||braces[0]!==w)return braces.flatMap(word=>expandWords(word,st));
 if(w.parts.length===1&&sole?.k==='lit'&&(sole.quoted||!/[*?\[]/.test(sole.s)))return [known(sole.s)];
 type Slot={s:string;glob:boolean};type Variant={fields:Slot[];boundary:boolean;bad?:Value};let variants:Variant[]=[{fields:[],boundary:false}];const alone:Variant[]=[];
 for(const part of w.parts){
  let values:Value[],split=false,glob=false,multi=false;
  if(part.k==='lit'){values=[known(part.s)];glob=!part.quoted&&/[*?\[]/.test(part.s);}
  else if(part.k==='glob'){values=[known(part.s)];glob=true;}
  else if(part.k==='tilde'){const home=st.dialect==='sh'?(lookup(st,'HOME')??st.home):st.home;values=[home==='\0opaque'?opaque('home'):known(part.user?(part.user==='root'?'/root':otherHome(home,part.user,st.platform)):home)];}
  else if(part.k==='subst'){const output=literalOutput(part.body,st);values=[output.k==='known'?known(output.s.replace(/\n+$/,'')):output];split=st.dialect==='sh'&&!part.quoted;glob=split;}
  else if(part.k==='value')values=[part.value];
  else if(part.k==='array'||part.k==='block')return [opaque(part.k)];
  else {if(part.name==='IFS'&&lookup(st,'IFS')===undefined)values=[known(' \t\n')];else values=parameter(part,st);split=st.dialect==='sh'&&!part.quoted;glob=split;multi=part.name==='@'||/\[@\]$/.test(part.name);
   // "$*" joins each list the positional parameters may hold; $* reads every alternative of every slot.
   if(part.name==='*'&&!split)values=positionalLists(values).map(list=>list.some(v=>v.k==='opaque')?opaque('positional-product'):known(list.map(v=>v.k==='known'?v.s:'').join(ifsOf(st)[0]??'')));
   else if(part.name==='*')values=values.flatMap(alternatives);}
  const ifs=ifsOf(st);
  const append=(v:Variant,value:Value):Variant=>{
   if(value.k==='opaque')return {...v,bad:value};
   const next:Variant={fields:v.fields.map(f=>({...f})),boundary:v.boundary,bad:v.bad};
   if(value.s===''&&!split&&!next.fields.length)next.fields.push({s:'',glob:false});
   for(const ch of value.s){if(split&&ifs.includes(ch)){if(next.fields.length)next.boundary=true;continue;}if(!next.fields.length||next.boundary){next.fields.push({s:'',glob:false});next.boundary=false;}const field=next.fields.at(-1)!;field.s+=ch;field.glob||=glob&&/[*?\[]/.test(ch);}
   return next;
  };
  if(multi){const lists=positionalLists(values);variants=pairs(variants,lists).map(([v,list])=>{let next=v;for(let i=0;i<list.length;i++){if(i)next={...next,boundary:true};next=append(next,list[i]!);}return next;});}
  else{
   // Past the enumeration budget a protected literal is also read on its own.
   if(variants.length*values.length>BUDGET)for(const value of values)if(value.k==='known'&&st.lexicalProtected?.(value.s))alone.push({fields:[{s:value.s,glob:false}],boundary:false});
   variants=pairs(variants,values).map(([v,value])=>append(v,value));
  }
 }
 variants.push(...alone);
 const fields=variants.map(v=>v.bad?[v.bad]:v.fields.map(({s:field,glob}):Value=>{
  // S2 (closer): in cmd `*.*` selects every entry, exactly like `*`.
  const s=st.dialect==='cmd'&&glob?field.replace(/(^|[\\/])\*\.\*$/,'$1*'):field;
  if(!glob)return known(s);
  if(/^(?:\*|\*\*)$/.test(s))return {...known('.'),wholeDirGlob:true,globText:s};
  // Every subdirectory of the current directory: a wipe of a home or a root, routine in a project.
  if(/^\*\*?\/$/.test(s))return {...known('./'),wholeDirGlob:true,dirsOnly:true,globText:s};
  const whole=/^(.*[\\/])(?:\*\*?|\{\*,\.\*\})[\\/]?$/.exec(s);
  if(whole&&!/[*?\[\]]/.test(whole[1]!))return {...known(whole[1]!),wholeDirGlob:true,globText:s};
  // Every other wildcard is one model for sh, PowerShell and cmd (glob.ts): a base plus the segments the classifier walks.
  // sh text that carries Windows separators is read with both separators.
  return globValue(s,st.dialect==='sh'&&s.includes('\\')?'pwsh':st.dialect);
 }));
 return mergeFields(fields);
}
/** Assignment/option consumers request one field without unquoted field splitting. */
export function expandWord(w:Word,st:ShellState):Value {
 if(st.positionals&&w.parts.some(p=>p.k==='var'&&/^(?:\d+|[@*#])$/.test(p.name))){const values=st.positionals.map(positional=>fromValue(expandWord(w,{...st,positional,positionals:undefined})));return asValue(literalSet(values.flatMap(v=>v.values),values.some(v=>v.opaque)));}
 const words=expandWords({...w,parts:w.parts.map(p=>p.k==='var'?{...p,quoted:true}:p)},st);if(words.length===1)return words[0]!;if(words.some(v=>v.k==='opaque'))return opaque('fields');return known(words.map(v=>v.k==='known'?v.s:'').join(' '));
}
// Preserve CR and caret bytes for dialect-local parsing and exact POSIX heredoc delimiters.
// FF/VT must separate words instead of joining them.
export const cleanText=(text:string):string=>text.replace(/\\\r\n?/g,'\\\n').replace(/[\v\f]/g,' ').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g,'').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,'').replace(/[\u0000-\u0008\u000e-\u001f\u007f]/g,'');
/** The only shell operand-to-absolute conversion. Native effects retain host-relative resolution. */
export function toAbsolute(value:Value,inv:{cwd:Value;home?:string;drive?:string;platform?:NodeJS.Platform;dialect?:string;links?:Map<string,string>}):string[] {
 if(value.k==='opaque'||!value.s)return [];
 const windows=(inv.platform??process.platform)==='win32'||/^(?:[a-z]:|\\\\)/i.test(value.s)||inv.cwd.k==='known'&&/^[a-z]:/i.test(inv.cwd.s);
 const bases=inv.cwd.k==='known'?inv.cwd.candidates??[inv.cwd.s]:[''];
 const paths:string[]=[];
 for(const [base,candidate] of pairs(bases,value.candidates??[value.s])){
  const traverses=/[\\/]$|[\\/]\.$/.test(candidate);
  const canonical=posix.normalize(candidate);
  // Keep UNC's Windows interpretation alongside the canonical POSIX reading.
  const unc=(windows||inv.dialect==='pwsh'||inv.dialect==='cmd')&&/^\/\/[^/]+\/[^/]+/.test(candidate);
  const primary=unc?win32.normalize(candidate):/^(?:[a-z]:|\\)/i.test(candidate)?candidate:canonical;
  const posixDevice=canonical.startsWith('/dev/')?canonical:undefined;
  // WIPE-NARROW "check every target twice": Bash text seen from a Windows folder (Git Bash, WSL) keeps its POSIX reading of a root-relative path too
  const posixRoot=windows&&inv.dialect!=='pwsh'&&inv.dialect!=='cmd'&&/^\/(?!\/)/.test(candidate)&&canonical!==posixDevice?canonical:undefined;
  // Dot segments keep their physical reading through links before lexical normalization.
  for(let path of [primary,...(canonical!==candidate&&/(^|\/)\.\.?(\/|$)/.test(candidate)?[candidate]:[])]){
  if(windows||unc){
   path=path.replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i,'\\\\').replace(/^[\\/]{2}[?.][\\/](?=[a-z]:[\\/])/i,'');
   path=path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/|$)/i,(_,d:string)=>d.toUpperCase()+':/');
   const drive=inv.drive??/^([a-z]:)/i.exec(base)?.[1];
   // a bare drive (`C:`, `$env:SystemDrive`) handed to a recursive delete is read as that drive's root
   if(/^[a-z]:$/i.test(path))path+='/';
   if(/^[a-z]:[^\\/]/i.test(path)){if(!drive||path.slice(0,2).toLowerCase()!==drive.toLowerCase())continue;path=base.replace(/[\\/]$/,'')+'/'+path.slice(2);}
   // Preserve the Windows resolution first; WSL devices also keep their POSIX reading.
   else if(/^[\\/](?![\\/])/.test(path)){
    const home=inv.home?.startsWith('/')?inv.home.replace(/\/$/,''):undefined;
    if(drive&&!(home&&home.length>1&&(path===home||path.startsWith(home+'/'))))path=drive+path;
   }
   else if(!/^(?:[a-z]:[\\/]|\\\\|\/\/)/i.test(path)){if(!base)continue;path=base.replace(/[\\/]$/,'')+'/'+path;}
  }
  // Item 4(b): PowerShell or cmd text naming a root-relative Windows path, seen from a host with no drives, is read on the system drive.
  else if((inv.dialect==='pwsh'||inv.dialect==='cmd')&&/^\\(?![\\/])[^/]*$/.test(path))path='C:'+path;
  else if(!path.startsWith('/')){if(!base)continue;path=base.replace(/\/$/,'')+'/'+path;}
  // Overlay lookup uses lexical separators; a final link is followed only by traversal semantics.
  const flat=(s:string)=>s.replaceAll('\\','/').replace(/\/+/g,'/').replace(/\/\.(?=\/|$)/g,'').replace(/\/$/,'');
  const link=[...(inv.links??[])].sort((a,b)=>b[0].length-a[0].length).find(([name])=>flat(path).startsWith(flat(name)+'/')||flat(path)===flat(name)&&(value.wholeDirGlob||traverses));
  if(link)path=link[1]+flat(path).slice(flat(link[0]).length);
  // cmd and PowerShell read a backslash as a separator; on a Linux or Mac host their POSIX-rooted path folds it here (Windows paths fold in canonicalPath).
  if((inv.dialect==='cmd'||inv.dialect==='pwsh')&&!windows&&!unc&&path.startsWith('/'))path=path.replaceAll('\\','/');
  paths.push(path);
  }
  if(posixDevice)paths.push(posixDevice);
  if(posixRoot)paths.push(posixRoot);
  if((windows||unc)&&candidate.startsWith('//'))paths.push(canonical);
 }
 return [...new Set(paths)];
}
export function operand(value:Value,cwd:Value,inv:Omit<Parameters<typeof toAbsolute>[1],'cwd'>={}):Value {
 if(value.k==='opaque'||!value.s)return value;
 const paths=toAbsolute(value,{...inv,cwd});if(!paths.length)return opaque('cwd');
 let glob=value.glob;if(glob){const bases=toAbsolute(known('base' in glob?glob.base:glob.dir),{...inv,cwd});glob='base' in glob?{...glob,base:bases[0]??glob.base,dir:bases[0]??glob.dir}:{...glob,dir:bases[0]??glob.dir};}
 return {...value,s:paths[0]!,candidates:paths.length>1?paths:undefined,glob,drive:inv.drive};
}
