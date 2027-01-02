import { privateParkDirectory, parkProtocolOptions, parkFixtureMkdir as mkdirSync, parkFixtureWrite as writeFileSync, protectParkFixtureTree } from '../../testing/signal-park-fixture.ts';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {existsSync,readFileSync,readdirSync,statSync} from 'node:fs';
import {join,dirname} from 'node:path';
import {afterEach,beforeEach,expect,test} from 'vitest';
import {DATA_DIR} from '../../config.ts';
import {closeDatabase,database} from '../../database.ts';
import {downgradeInstallationMemorySchema,DATA_DIR_NAMES_AFTER_102,DATA_DIR_OWNER_DATA_AFTER_102,DATA_DIR_OWNER_NOTES_AFTER_102,DATA_DIR_DATABASES_AFTER_102,DATA_DIR_RECORDS_AFTER_102} from '../../installation-memory-downgrade.ts';
import {removeTempDirSync} from '../../testing/cleanup.ts';
import {recoverSignalPark} from './park.ts';
import * as old102 from '../../testing/frozen/inventory-102.ts';
import {signalDowngradeRefusal,preserveSignalForDowngrade} from './park-downgrade.ts';
const fence={lease:()=>"fixture-lease",discover:()=>true,host:()=> 'fixture',boot:()=> 'boot',uptime:()=>1};
beforeEach(async ()=>{closeDatabase();removeTempDirSync(DATA_DIR);privateParkDirectory(DATA_DIR);});afterEach(async ()=>{closeDatabase();removeTempDirSync(DATA_DIR);});
function put(file:string,value:unknown){mkdirSync(dirname(file),{recursive:true,mode:0o700});writeFileSync(file,Buffer.isBuffer(value)?value:JSON.stringify(value),{mode:0o600});}
for(const target of [10,13] as const)test(`RUN RED27 real downgrade target ${target} parks both components before restoration`,async ()=>{
 database();closeDatabase();protectParkFixtureTree(DATA_DIR);put(join(DATA_DIR,'install-id.json'),{installId:randomUUID()});const auth=randomBytes(128);put(join(DATA_DIR,'signal/auth/deep/key'),auth);
 const binding={connectionId:'legacy',generation:3,ownAci:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',ownDeviceId:2,linkedAt:1,chiefBotId:'chief'};
 const record={version:1,connectionId:'legacy',generation:3,enabled:true,paused:false,revoking:false,binding,account:'+15550001234'};
 put(join(DATA_DIR,'channels/signal/connection.json'),record);put(join(DATA_DIR,'channels/signal/legacy/receipts.json'),{fake:'receipt'});put(join(DATA_DIR,'channels/signal/legacy/outbox.json'),{fake:'outbox'});
 put(join(DATA_DIR,'signal/ingress/legacy.ndjson'),Buffer.from(''));put(join(DATA_DIR,'signal/ingress/legacy.tombstones.json'),[]);
 const names=['connector-health.json','connector-health.json.journal',`connector-health.json.123.${randomUUID()}.tmp`,'connector-notice-receipts.json','connector-notice-receipts.json.123.tmp'];for(const name of names)put(join(DATA_DIR,name),{fake:name});
 const ai=statSync(join(DATA_DIR,'signal')).ino,ci=statSync(join(DATA_DIR,'channels/signal')).ino;
 const result=await downgradeInstallationMemorySchema(DATA_DIR,target,{signal:{...parkProtocolOptions,fence}});
 expect(existsSync(join(DATA_DIR,'signal'))).toBe(false);expect(existsSync(join(DATA_DIR,'channels/signal'))).toBe(false);
 const ns=join(DATA_DIR,'recovery-quarantine/signal-parked'),[name]=readdirSync(ns),dir=join(ns,name!);
 expect(statSync(join(dir,'signal')).ino).toBe(ai);expect(statSync(join(dir,'channels-signal')).ino).toBe(ci);expect(readFileSync(join(dir,'signal/auth/deep/key'))).toEqual(auth);
 expect(result).toMatchObject({to:target,signalKept:expect.stringContaining('checks these files')});
 for(const source of names)expect(existsSync(join(DATA_DIR,source))).toBe(false);
 if(target===10)for(const name of readdirSync(DATA_DIR)){expect(old102.classifyDataDirEntry(name),name).toBeDefined();expect(old102.classifyDataDirEntry(name)?.backup,name).not.toBe('refused');}
 expect(recoverSignalPark(DATA_DIR,{...parkProtocolOptions,fence})).toMatchObject({state:'ready'});expect(statSync(join(DATA_DIR,'signal')).ino).toBe(ai);expect(statSync(join(DATA_DIR,'channels/signal')).ino).toBe(ci);expect(JSON.parse(readFileSync(join(DATA_DIR,'channels/signal/connection.json'),'utf8'))).toEqual(record);
},process.platform === 'win32' ? Math.max(120000, 300_000) : 120000);
test('RED26 refusal copy reflects read-only, metadata-only and moved stages',async ()=>{
 expect(signalDowngradeRefusal('read-only','unsafe')).toMatch(/^No Signal files were moved\./);
 expect(signalDowngradeRefusal('metadata','durability')).toMatch(/^Murage saved the recovery details\. No Signal files were moved\./);
 expect(signalDowngradeRefusal('moved','durability')).toMatch(/^Murage stopped after moving some Signal files\./);
 for(const stage of ['read-only','metadata','moved'] as const)expect(signalDowngradeRefusal(stage,'conflict')).not.toMatch(/Nothing was changed|two places|R[1-6]|H[1-3]/);
});
test('RED25 exact wipe implementation stays pinned',async ()=>{
 expect(createHash('sha256').update(readFileSync(new URL('./wipe.ts',import.meta.url))).digest('hex')).toBe('13edca28b698854b2a343b526684761ed50809688caebff22afc8570ac6d32c4');
});

test("RED25 removal arrays retain their exact literals",async ()=>{
 // MAIN RULING INT-CONFLICT-DEFAULT 4ea634a898 over 3893ef76f2:
 // Pin the complete product inventory, including derived I/O and WAL state.
 // MAIN RULING 2026-11-14 Signal ACL metadata is downgrade-cleaned (installation-memory-downgrade.ts); entry accepted
 // 1.0.20 fix/1020-downgrade-msg: the data-version marker (data-version.json) is derived and leaves with the 1.0.2 downgrade; entry added
 // 1.0.20 fix/1020-startup-all: the start-up note (boot-progress.json) names no data and leaves with the 1.0.2 downgrade; entry added
 // 1.0.21 fix/1020-selfheal: the 1.0.21 repair's progress beside an unreadable memory-repairs.json (memory-repairs-selfheal.json) leaves with the 1.0.2 downgrade; entry added
 // 1.0.21 phone: the automation ancestry ledger (automation-ancestry.json) is never restored and leaves with the 1.0.2 downgrade; entry added
 // 1.0.22 q1022-dgnames: the pre-upgrade copies note (memory-upgrade-copies.json, +.tmp) is never restored and leaves with the 1.0.2 downgrade; entries added
 // 1.0.22 fix/1022-row72-upmap: the plan-refusal file (chatgpt-refused-models.json) is excluded runtime state 1.0.2 does not classify and leaves with the 1.0.2 downgrade; entry added
 // H68 fdb68c0918 (day-watch.json) and H98 7c4e35275a (last-boot.json): runtime notes 1.0.2 never reads; entries added (this pin had not followed them)
 // 1.0.26 q1026-faults3 (board :32474): eleven 1.0.22+ runtime names (backup-runs.json ... skills-bulk) leave with the 1.0.2 downgrade; entries added.
 // MAIN :34050 classifies the Flux route success record as excluded; the 1.0.2 step back removes it (board :37026, FL102).
 // 1.0.26: the engine index pass mark (engine-index-pass-1026) is runtime state and leaves; the project update's copy (backups/) is owner data, preserved first. Entries added.
 // 1.0.27: the running engines note and its unfinished write (running-engines.json, +.tmp) are never restored and leave; entries added.
 // 1.0.29: the Grok plan card's press and "Not now" (grok-plan-move.json, grok-plan-later) are never restored and leave; entries added.
 // The 1.0.22+ owner data (memory core, set-aside memory, Chief handover, remote pause, project updates, Library proposals, sealed mail media) is copied to the preserved folder first: its own list, pinned below
 expect([...DATA_DIR_NAMES_AFTER_102]).toEqual(["browser-window", "model-catalogs", "claude-private", "claude-signin-answers.json", "data-version.json", "draft-only-cwd", "email-capabilities.json", "email-capabilities.json.tmp", "env", "feedback-install-id", "frozen-replies-recovery.json", "learning-paused-left.json", "memory-model-adopted.json", "memory-model-adopted.json.tmp", "memory-repairs.json", "memory-repairs.json.tmp", "memory-repairs-selfheal.json", "pending-grants.json", "setup-backup.json", "cloud-computer-turns.json", "cloud-computer-turns.json.unreadable", "news-signup.json", "health", "health-key", "sentinel-delivery.json", "power-guard-notice.json", "highlevel", ".signal-owner-only.json", "sentinel-io", "memory-index.db-walstop", "memory-index.db-walok", "memory-index.db-walattempt", "boot-progress.json", "automation-ancestry.json", "handoff-removals.json", "memory-upgrade-copies.json", "memory-upgrade-copies.json.tmp", "chatgpt-refused-models.json", "day-watch.json", "last-boot.json", "running-engines.json", "running-engines.json.tmp", "backup-runs.json", "engine-compaction-marks.json", "hosted-custody.jsonl", "memory-rescue.json", "memory-rescue.json.next", "no-limits-move.json", "flux-model-access.json", "flux-memory-choice", "grok-plan-move.json", "grok-plan-later", "project-exports", "run", "settings-journal.json", "skill-first-seen.db", "skills-bulk", "engine-index-pass-1026"]);
 expect([...DATA_DIR_OWNER_DATA_AFTER_102]).toEqual(["memcore.db", "memcore.db-wal", "memcore.db-shm", "memcore.db-journal", "memory-set-aside.db", "memory-set-aside.db-wal", "memory-set-aside.db-shm", "memory-set-aside.db-journal", "chief-transfer.json", "remote-control.json", "project-updates.json", "library-proposals", "mailbox-sealed-media", "backups"]);
 expect([...DATA_DIR_OWNER_NOTES_AFTER_102]).toEqual([".threads-follow-model-v1", "owner-prefs.json", "outside-state.jsonl"]);
 expect([...DATA_DIR_DATABASES_AFTER_102]).toEqual(["phone-calls.db", "phone-calls.db-journal", "phone-calls.db-shm", "phone-calls.db-wal"]);
 expect([...DATA_DIR_RECORDS_AFTER_102]).toEqual(["browser-modes.json", ".murage-root.json"]);
});

test('RED26 connector-only interruption never claims that Signal credential files moved',async ()=>{
 put(join(DATA_DIR,'connector-health.json.journal'),{fake:true});let caught:unknown;
 try{preserveSignalForDowngrade(DATA_DIR,{after:op=>{if(op==='rename')throw new Error('crash');}});}catch(error){caught=error;}
 expect((caught as Error).message).toMatch(/^Murage saved the recovery details\. No Signal files were moved\./);expect(existsSync(join(DATA_DIR,'signal'))).toBe(false);expect(existsSync(join(DATA_DIR,'channels/signal'))).toBe(false);
});
