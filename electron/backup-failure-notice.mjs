// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// W-D7 (0.1.60 Windows customer re-test 2): a backup that stopped was not
// announced. The window reopened exactly as before, and only Settings >
// Backups said "Needs attention". After the restart that follows a failed
// backup, the desktop now tells the server (POST /api/backup-failure-notice):
// the Inbox shows what failed and what to do for as long as backups need
// review, and one notification goes out per failure, not per start.
//
// BACKUP-SILENT-STOP (1.0.13): any job in review is reported, recorded reason
// or not, and the row stays up after the review is cleared until a backup
// actually succeeds. Nothing new is stored: the job, the existing failure note
// and the announced key say all of it.
import { incompleteBackup, RECOVERED_ROWS, RECOVERED_ROWS_NOTICE } from "../shared/backup-skipped.mjs";
import {readFileSync,writeFileSync,renameSync} from "node:fs";
import path from "node:path";
import {backupSentenceKey,normalizeCaptureFailure} from "../shared/backup-capture-failure.mjs";

const FILE="backup-failure-announced.json";

/** What to tell the server about the last backup, from the coordinator's
 * status and the failure last announced. Only the finite stage and code,
 * and the item inside the data folder it named, leave this function; `key`
 * stays on this computer. */
export function backupFailureNotice(status,announcedKey,folderName){
 // H10-3: the health status calls this failed too (deadline-passed), and the
 // schedule carries on: a daily backup whose catch-up window ended before it
 // could start. Nothing was tried, so no reason is on record. A backup still
 // waiting for its drive, space or a busy file is not told: Murage retries it
 // by itself (MAIN-RULING :20079).
 const interrupted=status?.waiting?.cause==="interrupted"||status?.waiting?.cause==="busy";
 const missingKey=status?.waiting?.code==="BACKUP_RECOVERY_KEY_MISSING";
 if(missingKey||(interrupted&&status.waiting.attempts>=2)){
   const key=status.waiting.base+":retry";
   return {body:{action:"report",stage:missingKey?"references":"capture",code:status.waiting.code,notify:key!==announcedKey,next:"automatic"},key};
 }
 const missed=status?.phase==="skipped"&&status.job?.error==="catchup-expired";
 const review=status?.phase==="needs-review"||missed;
 // With no reason on record this is the unknown failure, never "nothing to say".
 const failure=review?normalizeCaptureFailure(missed?{stage:"precondition"}:status.captureFailure??{}):normalizeCaptureFailure(status?.retainedFailure);
 if(!failure)return{body:{action:"clear"},key:null};
 const job=typeof status.job?.id==="string"?status.job.id.slice(0,200):"";
 // Pausing needs action even if this occurrence already promised an automatic retry.
 const daily=status.job?.occurrence?.includes(":daily:");
 const key=daily&&!missed?status.job.occurrence.replace(/:retry:[1-9][0-9]*$/,"")+":paused":
   missed?`${job}:deadline-passed`:`${job}:${failure.stage}:${failure.code}`;
 // The item inside the data folder, when the refusal names one (audit A-01).
 // The missing folder by its own name, as Settings says it (0.1.60 Windows final L1).
 const folder=failure.code==="BACKUP_FOLDER_MISSING"&&typeof folderName==="string"&&folderName.length<=120?folderName:null;
 const detail={action:"report",...failure,...(folder?{folder}:{})};
 // Already announced before the owner cleared it: the row stays, no second notification.
 // A daily backup that waited its whole day and was replaced unrun is a missed
 // one, told once by its own job (H10-3); its row too stays until a backup succeeds.
 const replaced=typeof status.retainedFailure?.job==="string"?`${status.retainedFailure.job.slice(0,200)}:deadline-passed`:null;
 const toldDuringWait=status.retainedFailure?.base&&announcedKey===status.retainedFailure.base+":retry";
 if(status.retry){
   const key=status.retry.base+":retry";
   const notify=(status.retry.attempts>=2||status.job.occurrence.includes(":manual:"))&&key!==announcedKey;
   return {body:{...detail,notify,next:"automatic"},key};
 }
 if(!review)return{body:{...detail,notify:replaced!==null&&replaced!==announcedKey&&!toldDuringWait,next:status.enabled?"retry":"off"},key:replaced};
 return{body:{...detail,notify:key!==announcedKey,...(status.enabled?{next:missed?"retry":"paused"}:{})},key};
}

/** True for the commit that stops the schedule, whichever path wrote it, and
 * for one the health status calls a passed deadline (a missed catch-up window;
 * a live wait's saved job reads the same, and its status says waiting; H10-3). */
export function backupStopCommitted(state){return state?.job?.phase==="needs-review"||(state?.job?.phase==="skipped"&&state.job.error==="catchup-expired");}

/** One announcement at a time: two overlapping ones would both read "not yet
 * announced" and show the same notification twice. */
export function serialAnnouncer(announce){
 let tail=Promise.resolve();
 return()=>{tail=tail.catch(()=>{}).then(()=>announce());return tail;};
}

export function readAnnouncedFailure(userData){
 try{const value=JSON.parse(readFileSync(path.join(userData,FILE),"utf8"));return typeof value?.key==="string"&&value.key.length<=400?value.key:null;}catch{return null;}
}
export function writeAnnouncedFailure(userData,key){
 const file=path.join(userData,FILE),temporary=`${file}.${process.pid}.tmp`;
 writeFileSync(temporary,JSON.stringify({version:1,key}),{mode:0o600});renameSync(temporary,file);
}

/** The notification's words: for a translated whole-sentence code, the
 * mirrored sentence for the app's locale (`words`, from
 * update-recovery-copy.mjs backupSentenceWords); otherwise the server's. */
export function backupFailureNoticeSentence(code,serverSentence,words){
 const mirrored=backupSentenceKey(code)&&words&&typeof words[code]==="string"?words[code]:null;
 return mirrored??serverSentence;
}

/** Tell the server once it is up. Never throws: an announcement is never
 * worth a failed start. */
export async function announceBackupFailure({status,folderName,userData,post,showNotice=()=>{},words}){
 try{
  const {body,key}=backupFailureNotice(status,readAnnouncedFailure(userData),folderName);
  const answer=await post(body);
  if(body.action==="report"&&body.notify&&answer?.reported===true&&typeof answer.sentence==="string"&&answer.sentence.length<=1000){
   writeAnnouncedFailure(userData,key);
   try{showNotice(backupFailureNoticeSentence(body.code,answer.sentence,words));}catch{/* the Inbox row still says it */}
  }
  return body;
 }catch{return null;}
}

// 1.0.7: a Back up now that worked said nothing once Murage reopened; only
// Settings > Backups showed it. One notification per such backup, after the
// reopen. Manual and first backups report success. Later daily copies
// stay quiet, and their page already lists what
// was left out. The words carry the backup folder's label and a count, never a
// file name or a path inside the data folder.
const RESULT_FILE="backup-result-announced.json";
const MANUAL=/^\d+:manual:/;

/** The sentence to show for the backup that just finished, or null. */
export function backupResultNotice(status,announcedKey,folderName){
 const job=status?.job,receipt=status?.lastVerified;
 const first=/^\d+:daily:first(?:$|:)/.test(job?.occurrence);
 if(!job||job.phase!=="returned"||typeof job.id!=="string"||typeof job.occurrence!=="string"||(!first&&!MANUAL.test(job.occurrence)))return null;
 if(!receipt||receipt.jobId!==job.id)return null;
 const key=job.id.slice(0,200);
 if(key===announcedKey)return null;
 const folder=typeof folderName==="string"&&folderName.length>0&&folderName.length<=120?folderName:"your backup folder";
 // GitHub #50: rows SQLite recovered are said in full, not counted with the items.
 const recovered=Array.isArray(status.lastSkipped?.items)&&status.lastSkipped.items.some(item=>item?.reason===RECOVERED_ROWS);
 const count=Number.isSafeInteger(status.lastSkipped?.count)&&status.lastSkipped.count>0?status.lastSkipped.count-(recovered?1:0):0;
 const left=(recovered?` ${RECOVERED_ROWS_NOTICE}`:"")+(count?` ${count} ${count===1?"item was":"items were"} left out. Settings → Backups and storage lists ${count===1?"it":"them"}.`:"");
 // A file Murage doesn't know stays where it is on every backup. The body counts it; only the owner's work changes the title.
 const items=status.lastSkipped?.items,onlyStrays=Array.isArray(items)&&items.length===status.lastSkipped.count&&items.every(item=>["rebuildable","unrecognised"].includes(item?.reason));
 return{key,...(first?{firstTime:status.schedule?.time,count,recovered}:{}),title:incompleteBackup(status.lastSkipped)&&!onlyStrays?"Backup saved, but not complete":"Backup saved and checked",body:`Your workspace is backed up to ${folder}.${left}`};
}

function readKey(userData,file){
 try{const value=JSON.parse(readFileSync(path.join(userData,file),"utf8"));return typeof value?.key==="string"&&value.key.length<=400?value.key:null;}catch{return null;}
}
function writeKey(userData,file,key){
 const target=path.join(userData,file),temporary=`${target}.${process.pid}.tmp`;
 writeFileSync(temporary,JSON.stringify({version:1,key}),{mode:0o600});renameSync(temporary,target);
}

/** Show the result once. Never throws: a notification is never worth a failed start. */
export function announceBackupResult({status,folderName,userData,showFirst,showNotice=()=>{}}){
 try{
  const notice=backupResultNotice(status,readKey(userData,RESULT_FILE),folderName);
  if(!notice)return null;
  const sent=()=>writeKey(userData,RESULT_FILE,notice.key);
  if(notice.firstTime&&showFirst){showFirst(notice,sent);return notice;}
  sent();
  try{showNotice(notice);}catch{/* the Backups page still says it */}
  return notice;
 }catch{return null;}
}
