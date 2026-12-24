// SPDX-License-Identifier: AGPL-3.0-or-later
import { copyFileSync } from "./counted-fs.ts";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from 'node:path';
import type { DatabaseSync } from "node:sqlite";
import { APPROVAL_OBJECTS, cancelOpenRecords } from './decision/records.ts';
import { assertEmptyOwnerLimitStorageForDowngrade } from './installation-app-schema-downgrade.ts';
import { OWNER_LIMIT_OBJECTS } from './owner-limit-continuation.ts';
import { beginWrite, endWrite, undoWrite } from './write-tx.ts';
import { syncDirectory } from './atomic.ts';

// bot-turn-state.json is folded into bots.json before either generic remover runs.
// 1.0.19 owner files 1.0.2 does not classify (its backup would refuse them): cloud computer state and connected-app waits.
// They are copied to the preserved sibling folder before removal, so nothing the owner had is lost.
const OWNER_STATE_AFTER_118 = ['cloud-computer-archive.json', 'cloud-computer-calls.json', 'composio-admission.json'] as const;
export const DATA_DIR_NAMES_AFTER_118 = ['bot-task-state', 'bot-turn-state.json', 'decision-gate.jsonl', 'decision-queues', 'restore-archives', 'restore-stuck-at', 'fence-notices', ...OWNER_STATE_AFTER_118] as const;
export const APPLICATION_DATA_PRESERVED = '.murage-application-data-preserved-';
/** Beside a preserved remote-control.json: the folder it came from and when (remote-control.ts takes the pause back from it). */
export const REMOTE_CONTROL_FROM = 'remote-control-from.json';
const PRESERVE = ['decision-queues', 'restore-archives', ...OWNER_STATE_AFTER_118] as const;
const fail = () => { throw Object.assign(new Error('DOWNGRADE_WORK_PENDING'), {code:'DOWNGRADE_WORK_PENDING'}); };
const has = (db:DatabaseSync, table:string) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
export function assertNoDecisionContinuations(db:DatabaseSync, beforeOwnerLimits = false):void {
  if (has(db, 'decision_continuations') && db.prepare('SELECT 1 FROM decision_continuations LIMIT 1').get()) fail();
  // Completed limit applications can still fence an older send. A Stop's epoch alone cannot (every owner Stop leaves one for good, a
  // words Forget's among them), so it refuses only beside an open limit approval: the rule the older targets use.
  if (beforeOwnerLimits) assertEmptyOwnerLimitStorageForDowngrade(db);
}
/** Keep original queue payloads and local restore archives outside the older
 * installation before removing their unknown names. Never follow links. `leave`: full paths that are not carried over (they go with their
 * name); a folder that holds nothing else is not carried over either. */
export function preservePost118Data(root:string, extra:readonly string[] = [], leave:readonly string[] = []):string|undefined {
  const left = new Set(leave);
  const onlyLeft = (path:string) => { if(!left.size || !lstatSync(path).isDirectory()) return false; const names=readdirSync(path); return names.length>0 && names.every(name=>left.has(join(path,name))); };
  const present = [...PRESERVE, ...extra].filter(name => existsSync(join(root, name)) && !onlyLeft(join(root, name)));
  if (!present.length) return;
  const destination = mkdtempSync(join(dirname(root), APPLICATION_DATA_PRESERVED));
  const flush = (path:string, directory=false) => {
    if (directory) { syncDirectory(path); return; }
    const fd=openSync(path, 'r+'); try {fsyncSync(fd);} finally {closeSync(fd);}
  };
  const copy = (source:string, target:string, depth=0) => {
    if(left.has(source)) return;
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
  // The remote pause copy names its folder and when it was made: the update takes the pause back from the newest copy of its own folder.
  if(present.includes('remote-control.json')) { writeFileSync(join(destination,REMOTE_CONTROL_FROM), JSON.stringify({dataDir:root, at:Date.now()}), {mode:0o600}); flush(join(destination,REMOTE_CONTROL_FROM)); }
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
    // 11 and 12 keep the owner-limit tables while approval_records leaves: a settled card's epoch left behind reads as an open card on a
    // rerun of a stopped step back, so the epochs leave in this same write (an open card still refuses first, nothing cancelled yet)
    if (!beforeOwnerLimits && has(db, 'owner_limit_card_epochs') && has(db, 'approval_records')) {
      assertEmptyOwnerLimitStorageForDowngrade(db);
      db.exec('DELETE FROM owner_limit_card_epochs');
    }
    cancelOpenRecords(db, 'Cancelled (version change)');
    for (const [kind, bucket] of [['TRIGGER', 'triggers'], ['INDEX', 'indexes'], ['TABLE', 'tables']] as const) {
      const names = beforeOwnerLimits ? [...OWNER_LIMIT_OBJECTS[bucket], ...APPROVAL_OBJECTS[bucket]] : APPROVAL_OBJECTS[bucket];
      for(const name of names)db.exec(`DROP ${kind} IF EXISTS ${name}`);
    }
    endWrite(db, 'decision_downgrade');
  } catch(error) {undoWrite(db, 'decision_downgrade'); throw error;}
}
