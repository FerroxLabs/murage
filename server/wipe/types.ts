// SPDX-License-Identifier: AGPL-3.0-or-later
import type { AlwaysAskHit } from '../always-ask.ts';
import type { ScriptEditPaths } from './script-edits.ts';
export type Dialect = 'sh' | 'pwsh' | 'cmd';
export type WordPart =
 | { k: 'lit'; s: string; quoted: boolean }
 | { k: 'var'; name: string; delayed?:boolean; op?: ':-'|'-'|':?'|'?'|':='|'='|':+'|'+'|'#'|'##'|'%'|'%%'|':'|'length'|'other'; arg?: Word; quoted: boolean }
 | { k: 'tilde'; user?: string }
 | { k: 'subst'; body: Script;quoted?:boolean }
 | {k:'value';value:Value}
 | {k:'array';words:Word[];loop?:boolean}
 | {k:'block';body:Script}
 | { k: 'glob'; s: string };
export type Word = { parts: WordPart[]; raw: string };
export type Redirect = { fd?: number; fdVar?: string; op: '>'|'>>'|'<'|'<<'|'<<-'|'<<<'|'&>'|'&>>'|'>&'|'<&'|'>|'|'<>'; target: Word; heredoc?: string; expanding?: boolean };
export type SimpleCommand = { assigns: { name: string; value: Word }[]; words: Word[]; redirects: Redirect[]; stdinHeredoc?: string };
export type Node = ({k:'block';body:Script} | {k:'func';name:string;body:Script} | { k: 'cmd'; c: SimpleCommand } | { k: 'group'; body: Script; subshell?: boolean } | { k:'subshell'; body:Script } | { k:'residual'; text:string; dialect:Dialect } | { k: 'pipe'; stages: Node[] } | { k: 'list'; items: Node[] }) & {join?:string;span:[number,number];cond?:boolean};
export type Script = { nodes: Node[]; incompleteTail: boolean; source?:string };
export type EntryOf={start:string;wholeTree:boolean;rootSelf?:boolean};
export type Value = { k: 'known'; s: string;entryOf?:EntryOf;entryAlternatives?:Value[]; wholeDirGlob?: boolean; dirsOnly?:boolean; callerGlobRelative?:boolean; candidates?:string[];mayOpaque?:boolean;glob?:import('./glob.ts').GlobSpec|{dir:string;pattern:string};globText?:string;recursiveGlob?:boolean;drive?:string } | { k: 'opaque'; why: string;entryOf?:EntryOf;entryAlternatives?:Value[] };
/** Options that belong to one shell process. */
export interface ProcOpts{nounset?:boolean;errexit?:boolean;allexport?:boolean;delayed?:boolean;strict?:boolean}
export type MaySet=Value & {values:string[];opaque:boolean;candidates?:string[];original?:string;maybeUnset?:boolean};
export type ShellState = { meter?:{calls:number};/** The text names no shell and this reading is a guess (a file it only writes may read as a command): it keeps the plain reading. */guessed?:boolean;pwshArgs?:Set<string>;namedFds?:Set<string>;fnStack?:string[];proc?:ProcOpts;exported?:Set<string>;exportedFns?:Set<string>;inheritedFns?:Set<string>;family?:'fish'|'csh';noEnv?:boolean; pipeFrom?:Invocation; piped?:boolean; produced?:Map<string,Invocation>; blocks?:Map<string,Script[]>;locals?:{env:Map<string,string|undefined>;vars:Map<string,MaySet>;delayed?:boolean}[];successCwd?:Value;startCwd?:string;oldpwd?:Value;dirStack?:Value[];drive?:string;functions?:Map<string,Script[]>;functionDepth?:number;links?:Map<string,string>;weak?:boolean;defining?:boolean;lexicalProtected?:(path:string)=>boolean;stdin?:Value;vars?:Map<string,MaySet>;arrays?:Map<string,Value[]>;positional?:Value[];positionals?:Value[][];ifs?:string;platform?:NodeJS.Platform; env: Map<string, string | undefined>; cwd: MaySet; home: string; dialect: Dialect; depth: number };
export type Invocation = {
 program: string; argv: Value[]; rawArgv: Word[];
 redirects: { op: Redirect['op']; target: Value }[];
 home?:string;env?:Map<string,string|undefined>;stdin?:Value;platform?:NodeJS.Platform;drive?:string;links?:Map<string,string>;stdout?:Value[];cwd: MaySet; dialect: Dialect; pipedFrom?: Invocation;
};
export type WipeEffect =
 | {k:'git-clean';target:Value;follow?:boolean}
 | { k: 'delete'; target: Value; recursive: boolean | 'unknown'; follow?:boolean }
 | { k: 'move-away'; source: Value; destination?:Value; follow?:boolean }
 | { k: 'sync-wipe'; dest: Value; follow?:boolean }
 | { k: 'device-write'; target: Value }
 | { k: 'disk-tool'; tool: string }
 | { k: 'write'; target: Value }
 | { k: 'uncertain-operands'; program: string; words: Value[];follow?:boolean };
/** Immutable child context retained before recursive flattening. */
export type InvocationSnapshot = Readonly<{
 program:string; argv:readonly Value[]; redirects:readonly {op:Redirect['op'];target:Value}[];
 cwd:MaySet; dialect:Dialect; platform?:NodeJS.Platform; home?:string; drive?:string; stdin?:Value;
 env:readonly (readonly [string,string|undefined])[]; links:readonly (readonly [string,string])[];
}>;
export type TargetReference = Readonly<{kind:'path';value:Value}> | Readonly<{
 kind:'disk-operands';destinations:readonly Value[];argv:readonly Value[];redirects:InvocationSnapshot['redirects'];
}>;
export type EffectRecord = Readonly<{
 effect:WipeEffect; origin:InvocationSnapshot;
 binding:Readonly<{kind:'targets';values:readonly [TargetReference,...TargetReference[]]}> |
 Readonly<{kind:'unknown-target';reason:string}>;
}>;
/** fault: the reader failed and this is the recovery reading; it never makes a release fingerprint (MAIN-RULING :32736). */
export type WipeScan = Readonly<{hit:AlwaysAskHit|null;records:readonly EffectRecord[];fault?:true}>;
/** 'unknown': no drive, system folder or home, and the project list cannot say whether it is a project. It is never a project folder. */
export type RootClass = 'fs-root'|'drive-root'|'home'|'homes-parent'|'os-dir'|'murage-data'|'project-root'|'unknown';
/** The project list's answers. A list that is not built says 'unknown', never yes and never an empty list. */
export interface ProjectList { protectedSubtreeChildren?(dir:string):string[]|'unknown';protectedChildren?(dir:string):string[]|'unknown';contains(path:string):boolean|'unknown';containsIdentity?(stat:PathStat):boolean|'unknown' }
export type Verdict = { k: 'run' } | { k: 'card'; rule: AlwaysAskHit['rule'] | 'wipe-check-fault'; what: string; effect?: WipeEffect; root?: RootClass };
export interface PathStat {dev:number|bigint|string;ino:number|bigint|string;isSymbolicLink?():boolean}
export interface PathPort { confirmMount?(p:string):boolean|null; mountId?(p:string):string|null;lstat?(p:string):PathStat|null;stat?(p:string):PathStat|null;statfs?(p:string):{type:number|bigint}|null; realpath(p: string): string | null; isBlockDevice(p: string): boolean | null }
export interface RegistryStats { replaceCalls: number; trieNodesTouched: number; realpathCalls: number; queries: number;mountRefreshes:number }
export interface WipeContext {
 /** Only the folder a delete surely names counts as the project folder: a `cd` that may not have run leaves two (Auto and Full access). */
 sure?:boolean;
 degraded?:boolean; cwd?: string; cwdOpaque?: boolean; workFolder?: string; project?: string; home?: string; dataDir?: string;
 env?: Readonly<Record<string,string|undefined>>; platform?: NodeJS.Platform;
 shell?: 'pwsh'; lang?: 'sh'|'pwsh'|'py'|'js'; dialect?: Dialect;
 /** OVERREACH #6: the script files this session wrote and a bounded reader for them. A command that runs one has the body read for the wipe check only. */
 sessionEdits?: ScriptEditPaths; /** those of `sessionEdits` only a shell command wrote */ shellScripts?: ReadonlySet<string>; sessionFile?: (path:string)=>{text:string}|'unavailable'; scriptDepth?: number;
 /** Test/host ports are injected once; ordinary callers use the singleton. */
 pathPort?: PathPort; mountInventory?:{contains(path:string):boolean;has?(path:string):boolean;add?(path:string):void;drop?(path:string):void};
 registry?: ProjectList;
}
export const known = (s: string): Extract<Value,{k:'known'}> & MaySet => ({k:'known',s,values:[s],opaque:false,original:s});
export const opaque = (why: string): Extract<Value,{k:'opaque'}> & MaySet => ({k:'opaque',why,values:[],opaque:true});
