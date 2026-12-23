// SPDX-License-Identifier: AGPL-3.0-or-later
// spawnSync's result ({status, stdout, stderr}) without blocking, so independent qualification children run side by side.
import {spawn} from 'node:child_process';
export function runChild(args,{timeout,...options}={}){
 return new Promise((resolve,reject)=>{
  // `timeout` ends the child like spawnSync does: status is then null, never 0.
  const child=spawn(process.execPath,args,{...options,timeout,stdio:['ignore','pipe','pipe']});
  let stdout='',stderr='';
  child.stdout.setEncoding('utf8').on('data',text=>{stdout+=text;});child.stderr.setEncoding('utf8').on('data',text=>{stderr+=text;});
  child.once('error',reject);child.once('close',(status,signal)=>resolve({status,signal,stdout,stderr}));
 });
}
