import { opendir, lstat } from "node:fs/promises";
import { classifyDataDirEntry } from "./data-dir-inventory.ts";
import { MAX_BACKUP_DURATION_MS, decideBackupBudget } from "../shared/backup-budget.mjs";
import { join, relative } from "node:path";
import { WINDOWS_BACKUP_BYTES } from "../shared/backup-max-bytes.mjs";
import { workspaceExclusions } from "./installation-state-snapshot.ts";

/** Count live inputs before the first receipt exists too. Never follow a shortcut for an estimate. */
export async function liveBackupBytes(root:string,initial:number|undefined,checkStop:()=>void,windows=false){
  let bytes=windows?undefined:initial;
  const pending=[root];
  const workspace=windows ? workspaceExclusions(root) : undefined;
  const linked=new Set<string>();
  while(pending.length){
    const directory=pending.pop()!;
    try{
      for await(const entry of await opendir(directory)){
        checkStop();
        if(directory===root){
          const kind=classifyDataDirEntry(entry.name)?.backup;
          if((!windows && (entry.name==="messages.db"||entry.name==="messages.db-wal"))||!kind||kind==="excluded"||kind==="refused")continue;
        }
        if(!entry.isDirectory()&&!entry.isFile())continue;
        const path=join(directory,entry.name);
        const stat=await lstat(path).catch(()=>null);
        if(stat?.isDirectory()){
          if(workspace?.skipFolder(path,relative(root,path)))continue;
          pending.push(path);
        }
        if(stat?.isFile()){
          if(workspace?.skipFile(path))continue;
          if(windows && stat.nlink>1){
            const key=stat.dev+":"+stat.ino;
            if(linked.has(key))continue;
            linked.add(key);
          }
          bytes=(bytes??0)+stat.size;
          if(windows ? bytes>WINDOWS_BACKUP_BYTES : decideBackupBudget({storedMs:1000,liveBytes:bytes})===MAX_BACKUP_DURATION_MS)return bytes;
        }
      }
    }catch{checkStop();} // An unreadable folder must not discard the sizes already counted.
  }
  return bytes;
}
