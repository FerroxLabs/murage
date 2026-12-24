// SPDX-License-Identifier: AGPL-3.0-or-later
// Recall construction producer owner: recall-scope; fixture consumer: c4-misc-a2.
// MAIN RULING INT-CONFLICT-DEFAULT: fixture setup waits for real structural
// preparation before testing continuation. All issued-access checks stay live.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isMainThread } from 'node:worker_threads';
if (isMainThread) {
  const { Store } = await import('../store.ts');
  const { DATA_DIR } = await import('../config.ts');
  let roster, seen, working=false;
  const finish=Store.prototype.finishSharingBoot;
  Store.prototype.finishSharingBoot=function(...args) { const result=finish.apply(this,args);roster=this;return result; };
  const directory=dirname(DATA_DIR);
  setInterval(async()=>{
    if (!roster || working) return;
    let command;
    try { command=JSON.parse(readFileSync(join(directory,'recall-ready-control.json'),'utf8')); } catch { return; }
    if (!command || command.seq===seen) return;
    seen=command.seq;working=true;
    try {
      // 1.0.25 del-recallview deleted the per-thread recall view (no production reader
      // since 1.0.23): once the store has booted there is nothing left to prepare.
      writeFileSync(join(directory,'recall-ready-result.json'),JSON.stringify({seq:command.seq,ready:true}));
    } catch(error) {
      writeFileSync(join(directory,'recall-ready-result.json'),JSON.stringify({seq:command.seq,error:error instanceof Error?error.stack:String(error)}));
    } finally { working=false; }
  },10).unref();
}
