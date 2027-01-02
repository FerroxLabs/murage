// SPDX-License-Identifier: AGPL-3.0-or-later
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { wipeBreaker, type WipeContext } from './wipe-breaker.ts';
import { scriptsWrittenBy } from './wipe/script-bodies.ts';
import { ScriptEditUnion, type ScriptEditPaths } from './wipe/script-edits.ts';
import { wipeContextFor, degradedWipeContext } from './wipe/context.ts';
import { outsideTurnKey, runningOutsideInstance, currentTurnEdits, recordCurrentTurnEdits, turnBegunAt, sessionEdits, observeTurnBegins } from './email/external-marks.ts';

const emptyFiles:ReadonlySet<string>=new Set();
/** Record allowed write attempts in the live turn journal. */
export function noteTurnScriptWrites(thread:string,provider:string,turn:string,paths:readonly string[]):void {
 recordCurrentTurnEdits(thread,provider,turn,paths.filter(path=>isAbsolute(path)));
}
/** Return current-turn journal entries without probing history. These entries
 * do not affect the narrow breaker, which never opens executable files. */
export function authenticatedTurnWrittenScripts(threadId:string,providerInstanceId:string,turnId:string):ReadonlySet<string>|undefined {
 const begun=turnBegunAt(threadId);
 if(outsideTurnKey(threadId)!==turnId||runningOutsideInstance(threadId)!==providerInstanceId||begun===undefined)return undefined;
 const files=currentTurnEdits(threadId,providerInstanceId,turnId);
 return files;
}
/** The scripts a chat's bot wrote with a shell command (`cat > clean.sh`), not a file tool. Kept apart from the session's edits: only the wipe
 * check reads them, so a file written this way never changes what else asks. In memory, newest kept. */
const shellScripts=new Map<string,Set<string>>();
// a fresh engine session starts without them, as its own edits do
observeTurnBegins((threadId,resumed)=>{if(!resumed)shellScripts.delete(threadId);});
const SHELL_THREADS_MAX=256,SHELL_SCRIPTS_MAX=512;
export function noteShellWrittenScripts(threadId:string,text:string,cwd:string|undefined):void {
 const written=scriptsWrittenBy(text,{cwd},homedir());
 if(!written.length)return;
 const kept=shellScripts.get(threadId)??new Set<string>();
 shellScripts.delete(threadId);shellScripts.set(threadId,kept);
 for(const path of written){kept.delete(path);kept.add(path);if(kept.size>SHELL_SCRIPTS_MAX)kept.delete(kept.values().next().value!);}
 if(shellScripts.size>SHELL_THREADS_MAX)shellScripts.delete(shellScripts.keys().next().value!);
}
/** `edits` with the scripts the chat's bot wrote with a shell command, and which of them no file tool wrote. */
export function withShellWrittenScripts(threadId:string|undefined,edits:ScriptEditPaths|undefined):Pick<WipeContext,'sessionEdits'|'shellScripts'> {
 const written=threadId===undefined?undefined:shellScripts.get(threadId);
 if(!written)return {sessionEdits:edits};
 const shellOnly = new Set([...written].filter(path => !edits?.has(path)));
 return { sessionEdits: new ScriptEditUnion(edits, shellOnly), shellScripts: shellOnly };
}
/** OVERREACH #6: the scripts the running session wrote, for the wipe check on a command that runs one. Nothing when no session is running. */
export function sessionScriptContext(threadId:string):Pick<WipeContext,'sessionEdits'|'shellScripts'> {
 try{const instance=runningOutsideInstance(threadId),written=withShellWrittenScripts(threadId,instance?sessionEdits(threadId,instance):undefined);return written.sessionEdits?written:{};}catch{return {};}
}
export function turnWrittenScripts(threadId:string,providerInstanceId:string,turnId:string):ReadonlySet<string> {
 return authenticatedTurnWrittenScripts(threadId,providerInstanceId,turnId)??emptyFiles;
}
/** Compatibility probe: recovery uses the same narrow breaker, with no
 * executable allowlist, eval resolution, or included-file reads. */
export function recoveryExecutesScript(text:string,context:WipeContext=wipeContextFor('','',degradedWipeContext())):boolean { return wipeBreaker(text,context)!==null; }

interface RecoveryRequest {threadId:string;providerInstanceId:string;turnId:string;requestId:string}
const recoveryRequests=new Set<string>();
const recoveryKey=(request:RecoveryRequest)=>JSON.stringify([request.threadId,request.providerInstanceId,request.turnId,request.requestId]);
/** Host-only registration: no provider input or serialized flag can set this. */
export function registerRecoveryScriptRequest(request:RecoveryRequest):()=>void {
 const key=recoveryKey(request);recoveryRequests.add(key);return ()=>{recoveryRequests.delete(key);};
}
export function isRecoveryScriptRequest(request:RecoveryRequest):boolean{return recoveryRequests.has(recoveryKey(request));}

/** Retired file-reader surface retained for integrations compiled during this train.
 * The narrow breaker inspects only the submitted command, never included files. */
export function* writtenScriptTexts(_commands:Iterable<{words:string[];program:string;args:string[];cwd?:string;stdin?:string}>,_options:{cwd?:string;project?:string;files?:ReadonlySet<string>}):Generator<{text:string;lang:'sh'|'py'|'js'|'pwsh';cwd?:string;wipe:boolean}> {}
