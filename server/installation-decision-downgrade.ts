// SPDX-License-Identifier: AGPL-3.0-or-later
import { copyFileSync } from "./counted-fs.ts";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from 'node:path';
import type { DatabaseSync } from "node:sqlite";
import { APPROVAL_OBJECTS, cancelOpenRecords } from './decision/records.ts';
import { OWNER_LIMIT_OBJECTS } from './owner-limit-continuation.ts';
import { beginWrite, endWrite, undoWrite } from './write-tx.ts';
import { syncDirectory } from './atomic.ts';

// bot-turn-state.json is folded into bots.json before either generic remover runs.
// 1.0.19 owner files 1.0.2 does not classify (its backup would refuse them): cloud computer state and connected-app waits.
// They are copied to the preserved sibling folder before removal, so nothing the owner had is lost.
const OWNER_STATE_AFTER_118 = ['cloud-computer-archive.json', 'cloud-computer-calls.json', 'composio-admission.json'] as const;
export const DATA_DIR_NAMES_AFTER_118 = ['bot-task-state', 'bot-turn-state.json', 'decision-gate.jsonl', 'decision-queues', 'restore-archives', 'restore-stuck-at', 'fence-notices', ...OWNER_STATE_AFTER_118] as const;
const PRESERVE = ['decision-queues', 'restore-archives', ...OWNER_STATE_AFTER_118] as const;
const fail = () => { throw Object.assign(new Error('DOWNGRADE_WORK_PENDING'), {code:'DOWNGRADE_WORK_PENDING'}); };
const has = (db:DatabaseSync, table:string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
export function assertNoDecisionContinuations(db:DatabaseSync, beforeOwnerLimits = false):void {
  // Completed limit applications can still fence an older send.
  const tables = beforeOwnerLimits ? ['decision_continuations', ...OWNER_LIMIT_OBJECTS.tables] : ['decision_continuations'];
  for (const table of tables) {
    if (has(db, table) && db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()) fail();
  }
}
/** Keep original queue payloads and local restore archives outside the older
 * installation before removing their unknown names. Never follow links. */
export function preservePost118Data(root:string):string|undefined {
  const present = PRESERVE.filter(name => existsSync(join(root, name)));
  if (!present.length) return;
  const destination = mkdtempSync(join(dirname(root), '.murage-application-data-preserved-'));
  const flush = (path:string, directory=false) => {
    if (directory) { syncDirectory(path); return; }
    const fd=openSync(path, 'r+'); try {fsyncSync(fd);} finally {closeSync(fd);}
  };
  const copy = (source:string, target:string, depth=0) => {
    const stat=lstatSync(source);
    if(stat.isSymbolicLink() || depth>64) fail();
    if(stat.isDirectory()) {
      mkdirSync(target, {mode:0o700});
      for(const name of readdirSync(source)) copy(join(source,name),join(target,name),depth+1);
    } else if(stat.isFile() && stat.nlink===1) copyFileSync(source,target);
    else fail();
    flush(target, stat.isDirectory());
  };
  for(const name of present) copy(join(root,name),join(destination,name));
  flush(destination, true); flush(dirname(root), true);
  return destination;
}
export function removePost118Data(root:string):string[] {
  const removed:string[]=[];
  for(const name of DATA_DIR_NAMES_AFTER_118)if(existsSync(join(root,name))) {
    rmSync(join(root,name),{recursive:true,force:true}); removed.push(name);
  }
  return removed;
}
/** Old builds cannot read approval authority. Terminal transcript actions stay
 * visible, and durable source payloads have already been preserved separately. */
export function downgradeDecisionTables(db:DatabaseSync, beforeOwnerLimits = false):void {
  beginWrite(db, 'decision_downgrade');
  try {
    assertNoDecisionContinuations(db, beforeOwnerLimits);
    cancelOpenRecords(db, 'Cancelled (version change)');
    for (const [kind, bucket] of [['TRIGGER', 'triggers'], ['INDEX', 'indexes'], ['TABLE', 'tables']] as const) {
      const names = beforeOwnerLimits ? [...OWNER_LIMIT_OBJECTS[bucket], ...APPROVAL_OBJECTS[bucket]] : APPROVAL_OBJECTS[bucket];
      for(const name of names)db.exec(`DROP ${kind} IF EXISTS ${name}`);
    }
    endWrite(db, 'decision_downgrade');
  } catch(error) {undoWrite(db, 'decision_downgrade'); throw error;}
}
