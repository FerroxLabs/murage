// SPDX-License-Identifier: AGPL-3.0-or-later
// Send-schema producer: tri-s1-rd. Snapshot compatibility consumer: c4-misc-d.
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { initializeMessageTables } from './message-tables.ts';
import { initializeOwnerSends } from './send-store.ts';
import { inspectInstallationDatabase } from './installation-database-snapshot.ts';
import { downgradeOwnerSendAskProof, downgradePhoneObjectsTo108 } from './installation-app-schema-downgrade.ts';

it.each([false, true])('snapshot: actual historical owner-send migration retains exact schema compatibility, before turn-id=%s', beforeTurn => {
  const db = new DatabaseSync(':memory:');
  try {
    initializeMessageTables(db); initializeOwnerSends(db);
    for (const name of ['late_refused', 'isolated', 'via_proof', 'attachments', 'via_device', 'queue_only', 'via', ...(beforeTurn ? ['turn_id'] : [])]) {
      db.exec('ALTER TABLE owner_sends DROP COLUMN ' + name);
    }
    expect(() => inspectInstallationDatabase(db)).not.toThrow();
    initializeOwnerSends(db);
    expect(() => inspectInstallationDatabase(db)).not.toThrow();
    db.exec('ALTER TABLE owner_sends ADD COLUMN arbitrary_proof TEXT');
    expect(() => inspectInstallationDatabase(db)).toThrow(expect.objectContaining({ code: 'DATABASE_SCHEMA_UNSUPPORTED' }));
  } finally { db.close(); }
});

it.each(['proof', 'phone'] as const)('snapshot: the real %s downgrade is accepted before and after reopening a settled send', kind => {
  const db = new DatabaseSync(':memory:');
  try {
    initializeMessageTables(db); initializeOwnerSends(db);
    db.exec("INSERT INTO owner_sends(kind,owner_id,thread_id,queue_id,fingerprint,status,created_at,updated_at) VALUES('bot','fixture','thread','queue','digest','delivered',1,1)");
    if (kind === 'proof') downgradeOwnerSendAskProof(db);
    else downgradePhoneObjectsTo108(db);
    expect(() => inspectInstallationDatabase(db)).not.toThrow();
    initializeOwnerSends(db);
    expect(() => inspectInstallationDatabase(db)).not.toThrow();
    db.exec('ALTER TABLE owner_sends ADD COLUMN arbitrary_proof TEXT');
    expect(() => inspectInstallationDatabase(db)).toThrow(expect.objectContaining({ code: 'DATABASE_SCHEMA_UNSUPPORTED' }));
  } finally { db.close(); }
});

// q1026-stepsettled (imgCHS5 port): the step back now drops isolated and late_refused on a settled queue too. Builds before it kept both
// there: a backup written right after that step back, or after the next open, still passes today's backup check (keptFlags in the snapshot).
// The rest is 1.0.18's layout (fc3782abe834bb0a62c96437bff78ac4dbd96eeb:server/send-store.ts).
const OWNER_SENDS_117_118 = ['seq', 'kind', 'owner_id', 'thread_id', 'send_id', 'queue_id', 'fingerprint', 'text', 'prompt', 'reply_to_id', 'origin', 'mode',
  'responder_id', 'existing_message_id', 'message_id', 'status', 'dispatched', 'created_at', 'updated_at', 'notice', 'restore_held', 'restore_gen', 'stopped',
  'stop_gen', 'action_id', 'turn_id', 'via', 'queue_only', 'via_device', 'attachments'];
const ownerSendColumns = (db: DatabaseSync) => (db.prepare('PRAGMA table_info(owner_sends)').all() as Array<{ name: string }>).map(column => column.name);
it('stepsettled: the step-back layout older builds left on a settled queue (flags kept) is still accepted', () => {
  const db = new DatabaseSync(':memory:');
  try {
    initializeMessageTables(db); initializeOwnerSends(db);
    db.exec('ALTER TABLE owner_sends DROP COLUMN via_proof');
    expect(ownerSendColumns(db)).toEqual([...OWNER_SENDS_117_118, 'isolated', 'late_refused']);
    expect(() => inspectInstallationDatabase(db)).not.toThrow();
    initializeOwnerSends(db);
    expect(() => inspectInstallationDatabase(db)).not.toThrow();
  } finally { db.close(); }
});
