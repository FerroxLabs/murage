import {assertUnlinked,safeWipeSync} from "../server/testing/safe-wipe.mjs";
import {createHash} from "node:crypto";
import {join} from "node:path";
import {readdirSync,constants,openSync,closeSync,readSync,writeSync,lstatSync,fstatSync} from "node:fs";
import {Worker,parentPort,workerData,receiveMessageOnPort} from "node:worker_threads";

/** Under the work directory lease, discard only scratch created by mkdtemp. */
export function sweepScratch(directory,keep){
 assertUnlinked(directory);
 for(const entry of readdirSync(directory,{withFileTypes:true})){
  if(!entry.isDirectory()||!/^(capture|restore)-[A-Za-z0-9]{6}$/.test(entry.name)||entry.name===keep)continue;
  safeWipeSync(join(directory,entry.name),{within:directory,noLinks:true});
 }
}

/** Hash the admitted bytes once, optionally making the private upload copy. */
export function archiveDigest(path,bytes,destination){
 const before=lstatSync(path,{bigint:true});
 const same=stat=>["dev","ino","mode","size","nlink","mtimeNs","ctimeNs"].every(key=>stat[key]===before[key]);
 if(!before.isFile()||before.nlink!==1n||before.size!==BigInt(bytes))throw Error("RESTIC_ARCHIVE_CHANGED");
 const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 let out;
 try{
  if(!same(fstatSync(fd,{bigint:true})))throw Error("RESTIC_ARCHIVE_CHANGED");
  if(destination)out=openSync(destination,"wx",0o600);
  const hash=createHash("sha256"),buffer=Buffer.alloc(65536);
  for(let offset=0;offset<bytes;){
   const n=readSync(fd,buffer,0,Math.min(buffer.length,bytes-offset),offset);
   if(!n)throw Error("RESTIC_ARCHIVE_CHANGED");
   hash.update(buffer.subarray(0,n));offset+=n;
   if(out!==undefined)for(let written=0;written<n;){
    const size=writeSync(out,buffer,written,n-written);
    if(!size)throw Error("RESTIC_ARCHIVE_CHANGED");
    written+=size;
   }
  }
  if(!same(fstatSync(fd,{bigint:true}))||!same(lstatSync(path,{bigint:true})))throw Error("RESTIC_ARCHIVE_CHANGED");
  return hash.digest("hex");
 }finally{closeSync(fd);if(out!==undefined)closeSync(out);}
}

export function runArchiveWorker(task,signal){
 return new Promise((resolve,reject)=>{
  signal?.throwIfAborted();
  const worker=new Worker(new URL("./backup-archive.mjs",import.meta.url),{workerData:{archiveTask:task}});
  // An export owns a partial file in the chosen folder and must unwind its cleanup.
  const stop=()=>task.copy?worker.postMessage("stop"):void worker.terminate();
  signal?.addEventListener("abort",stop,{once:true});
  worker.once("message",resolve);
  worker.once("error",reject);
  worker.once("exit",()=>{
   signal?.removeEventListener("abort",stop);
   reject(Error("RESTIC_ARCHIVE_CHANGED"));
  });
 });
}

if(parentPort&&workerData?.archiveTask){
 const task=workerData.archiveTask;
 if(task.copy){
  const {exportRemoteBackup,discardDownloadedCopy}=await import("./backup-remote-export.mjs");
  const result=exportRemoteBackup(task.copy,task.folder,{...task.options,interrupted:()=>!!receiveMessageOnPort(parentPort)});
  discardDownloadedCopy(task.copy,task.options.sourceRoot);
  parentPort.postMessage(result);
 }else parentPort.postMessage(archiveDigest(task.path,task.bytes,task.destination));
}
