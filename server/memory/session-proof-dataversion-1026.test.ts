// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1026-basemerge (ledger G09: this witness and the session-proof.ts:366/:372 fix); session-proof.ts itself = recall-s1s2g / the
// dev/1026-next memory lineage; ruling = MAIN. OPEN NO-OWNER none.
// MAIN 11-21 22:45Z DATA_VERSION READS: the checkpoint's lock guard reads data_version before the writer lock and again under it; a commit
// by another connection in between must keep the checkpoint from being written. With a TEMP view named pragma_data_version answering a
// constant, the table-valued form (cfd7934ad2) reads 7 twice and writes the checkpoint anyway; the PRAGMA statement sees the commit.
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { removeTempDirSync } from '../testing/cleanup.ts';
import { DATA_DIR } from '../config.ts';
import { closeDatabase, database } from '../database.ts';
import { LineageAllowance } from './lineage-allowance.ts';
import { proofModule, setupProofFixture, receipts } from './session-proof-fixture.ts';

beforeEach(()=>{closeDatabase();removeTempDirSync(DATA_DIR);mkdirSync(DATA_DIR,{recursive:true});});
afterEach(async()=>{const p=await proofModule();p.setSessionProofCommitFaultForTest?.(undefined);closeDatabase();});

it('G09 session-proof.ts:366/:372 proveRetainedSession: a commit by another connection between the lock-guard reads keeps the checkpoint unwritten under a TEMP view named pragma_data_version',async()=>{
 const f=setupProofFixture('direct'),p=await proofModule();await receipts(f,1);
 const db=database();
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
 db.exec('CREATE TEMP VIEW pragma_data_version AS SELECT 7 AS data_version');
 const upTo=()=>Number(db.prepare('SELECT up_to FROM memory_session_checks').get()?.up_to??-1);
 // control: nothing else committed, so the guard holds and the new receipt's checkpoint is written
 const first=upTo();
 await receipts(f,1);
 expect(p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true})).toEqual({kind:'resume'});
 const second=upTo();
 expect(second,'nothing moved between the guard reads: the checkpoint advances').toBeGreaterThan(first);
 // another connection commits after the first guard read and before the writer lock
 await receipts(f,1);
 const writer=new DatabaseSync(String((db as unknown as {location():string}).location()));
 try {
  p.setSessionProofCommitFaultForTest(()=>{writer.exec('UPDATE memory_meta SET data_revision=data_revision+1');});
  p.proveRetainedSession(LineageAllowance.tool(),f.key,{access:f.access,disclosed:true});
 } finally {p.setSessionProofCommitFaultForTest(undefined);writer.close();}
 expect(upTo(),'another connection committed between the guard reads: the checkpoint is not written').toBe(second);
});
