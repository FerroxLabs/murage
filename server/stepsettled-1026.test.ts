// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-stepsettled (MAIN-RULING on :39096, INTAKE-GAP :37322, candidate fix/imgCHS5 4b9c4299fb): the step back to 1.0.17/1.0.18 through the
// real recovery command (installation-recovery memory-downgrade --to 13) on a messages.db this build made, with settled sends in owner_sends.
// The real 1.0.18 backup check (.vrel-ref, fc3782abe8) must accept the file it leaves, and a send whose isolated or late_refused record
// 1.0.18 cannot keep must refuse before any write, the file byte for byte as it was.
// H283 (designs/DESIGN-STEPSETTLED-1026.md, built): the receipts leave on the step back only when no row is HELD. A delivered send settled through
// SendStore alone keeps an open receipt (the turn's own settle ends it), an O row: W1 refuses send-open before any write. Finished sends ended
// by a real turn step back and pass the shipped 1.0.18 check, live file as it is (W3's check), on a booted server: stepsettled-stop-return-1026.test.ts W-A.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { haveVRel, realVRel } from "./test-support/restore-vrel.ts";
import { SendStore } from "./send-store.ts";
import { SendAttemptStore } from "./send-attempt-state.ts";
import { finishedHistory } from "./test-support/stepsettled-history.ts";
import { sqliteFilesDigest } from "./test-support/sqlite-files-digest.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";

const roots: string[] = [];
afterEach(async () => { closeDatabase(); await stopWalMaintenance(); for (const root of roots.splice(0)) removeTempDirSync(root); });

// W2 only: two settled owner_sends rows written by hand, both flags 0 (its refusal is read before any receipt matters)
const SETTLED = "INSERT INTO owner_sends(kind,owner_id,thread_id,send_id,queue_id,fingerprint,text,status,created_at,updated_at,message_id,turn_id) VALUES"
  + "('bot','fixture','thread','send-1','queue-1','digest','','delivered',1,2,'m1','T1'),('bot','fixture','thread','send-2','queue-2','digest','','cancelled',3,4,NULL,NULL)";

/** A stopped installation whose messages.db is the one this build creates, with the given rows written into it. */
async function home(rows: string | ((db: DatabaseSync) => void), history = 0): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "stepsettled-")); roots.push(root);
  const data = join(root, "home"); mkdirSync(data);
  mkdirSync(DATA_DIR, { recursive: true }); database(); closeDatabase(); await stopWalMaintenance();
  copyFileSync(join(DATA_DIR, "messages.db"), join(data, "messages.db"));
  const db = new DatabaseSync(join(data, "messages.db"));
  try {
    if (history) finishedHistory(db, history);
    if (typeof rows === "string") db.exec(rows); else rows(db);
  } finally { db.close(); }
  return data;
}
/** Real SendStore admission writes both receipts. Settling the delivered queue projection alone leaves its receipt open. */
function sent(db: DatabaseSync): void {
  const sends = new SendStore(() => db);
  const delivered = sends.accept({ kind: "bot", ownerId: "fixture", threadId: "thread", sendId: "send-1", fingerprint: "send-1", text: "words" }).row;
  sends.settle(delivered.seq, "delivered", "m1");
  const cancelled = sends.accept({ kind: "bot", ownerId: "fixture", threadId: "thread", sendId: "send-2", fingerprint: "send-2", text: "words", status: "cancelled" }).row;
  sends.settle(cancelled.seq, "cancelled");
  expect(Number((db.prepare("SELECT COUNT(*) AS n FROM send_attempts WHERE send_id IN ('send-1','send-2')").get() as { n: number }).n), "setup: both receipts written and kept").toBe(2);
}
/** The real 1.0.18 backup check on the file the step back left, read as 1.0.18's published backup is (one VACUUM, settleFtsCopy), as DG1 D
 * does: the live file as it is is W3. */
async function checkedBy118(data: string, root: string): Promise<unknown> {
  const old = await realVRel();
  const live = new DatabaseSync(join(data, "messages.db")), copy = join(root, "as-118-backup.db");
  try { live.prepare("VACUUM INTO ?").run(copy); } finally { live.close(); }
  const db = new DatabaseSync(copy);
  try { old.inspectInstallationDatabase(db); return "accepted"; }
  catch (error) { return { code: (error as { code?: unknown }).code }; }
  finally { db.close(); }
}
const stepBack = (data: string, to = 13) => installationRecoveryCommand(["memory-downgrade", "--data-dir", data, "--to", String(to)])
  .then(() => "downgraded", (error: { code?: unknown; reason?: unknown }) => `${String(error.code)}/${String(error.reason)}`);

// control: the same file with an empty owner_sends steps back and passes the 1.0.18 check, so W1's rows are what decide it
it("stepsettled W0 control: with no sends the stepped-back file passes the real 1.0.18 backup check", async () => {
  expect(haveVRel, "setup: .vrel-ref (1.0.18, fc3782abe8) is staged").toBe(true);
  const data = await home("SELECT 1");
  expect(await stepBack(data), "setup: the step back runs").toBe("downgraded");
  expect(await checkedBy118(data, join(data, "..")), "stepsettled W0: empty queue accepted").toBe("accepted");
});

it("stepsettled W1: a send whose receipt is still open refuses the step back with send-open, before any write, every send kept", async () => {
  const data = await home(sent);
  const file = join(data, "messages.db");
  const hash = () => sqliteFilesDigest(file);
  const before = hash();
  expect(await stepBack(data), "stepsettled W1: an open receipt refuses with the send-open reason").toBe("DOWNGRADE_WORK_PENDING/send-open");
  expect(hash(), "stepsettled W1: the refusal leaves messages.db as it was").toBe(before);
  const db = new DatabaseSync(file);
  try {
    expect(db.prepare("SELECT send_id, status, message_id FROM owner_sends ORDER BY seq").all().map(row => ({ ...row })), "stepsettled W1: both sends kept")
      .toEqual([{ send_id: "send-1", status: "delivered", message_id: "m1" }, { send_id: "send-2", status: "cancelled", message_id: null }]);
  } finally { db.close(); }
});

it.each(["isolated", "late_refused"])("stepsettled W2: a settled send with %s=1 refuses the step back before any write", async flag => {
  const data = await home(`${SETTLED}; UPDATE owner_sends SET ${flag}=1 WHERE queue_id='queue-2'`);
  const file = join(data, "messages.db");
  const hash = () => sqliteFilesDigest(file);
  const before = hash();
  expect(await stepBack(data), `stepsettled W2: ${flag}=1 refuses with the send-record reason`).toBe("DOWNGRADE_WORK_PENDING/send-record");
  expect(hash(), `stepsettled W2: ${flag}=1 leaves messages.db as it was`).toBe(before);
});

// W-N (page row W-N): reasons no waiting ends come first: F, then U, then S, then the flagged-send line, then O. Each row starts from W1's open receipts (O)
// and adds the earlier reasons; the step refuses with the earliest one and leaves messages.db as it was.
const FORGOTTEN = "INSERT INTO retired_send_ids(key_id,digest_version,digest,kind,retired_at) VALUES ('key','1','digest','send',1)";
const UNKNOWN = "UPDATE send_attempts SET delivery='uncertain' WHERE send_id='send-1'";
const FLAGGED = "UPDATE owner_sends SET isolated=1 WHERE send_id='send-2'";
// S: a stopped line still in its conversation, kept from the bot only by its not_submitted mark (receipt gone or terminal)
const LINE = (thread: string, id: string, json = "{}") => `INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES ('${thread}','${id}',5,'user','text','words','${json}')`;
const MARK = (thread: string, id: string) => `INSERT INTO send_replay_exclusions(thread_id,message_id,attempt_id,reason,revision) VALUES ('${thread}','${id}',NULL,'not_submitted',1)`;
const STOPPED = `${LINE("thread", "m-stopped")}; ${MARK("thread", "m-stopped")}`;
// S through a copy: the conversation that held the stopped line is gone, a line in another one is copied from it (memory/replay-walk.ts copyOf)
const COPIED = `${MARK("gone", "m-stopped")}; ${LINE("other", "m-copy", '{"copyOf":{"threadId":"gone","messageIds":["m-stopped"]}}')}`;
// a mark whose line and every copy are gone guards nothing: FINISHED, so only W1's open receipt (O) is left
const GONE = MARK("gone", "m-stopped");
const reasonRows = [
  ["send-unsent", [STOPPED, FLAGGED]],
  ["send-unsent", [COPIED]],
  ["send-open", [GONE]],
  ["send-forgotten", [FORGOTTEN, UNKNOWN, STOPPED, FLAGGED]],
  ["send-unknown", [UNKNOWN, STOPPED, FLAGGED]],
  ["send-record", [FLAGGED]],
  ["send-open", []],
] as const;
it.each(reasonRows.flatMap(([reason, extra], index) => [10, 1000].map(count => ({ index, reason, extra, count }))))(
  "stepsettled W-N row $index: $reason first with $count finished sends", async ({ reason, extra, count }) => {
  const data = await home(db => { sent(db); for (const sql of extra) db.exec(sql); }, count);
  const file = join(data, "messages.db");
  const hash = () => sqliteFilesDigest(file);
  const before = hash();
  expect(await stepBack(data), `stepsettled W-N: ${reason} is the reason given`).toBe(`DOWNGRADE_WORK_PENDING/${reason}`);
  expect(hash(), `stepsettled W-N: ${reason} leaves messages.db as it was`).toBe(before);
});

// Exact variants of the held receipt state are surrounded by finished sends written through the production receipt lifecycle.
const ATTEMPT = (id: string, phase: string, outcome: string | null, delivery = "submitted", queue: string | null = null, message: string | null = null) =>
  `INSERT INTO send_attempts(attempt_id,owner_id,bot_id,thread_id,send_id,fingerprint,isolated,queue_only,phase,delivery,replay_policy,revision,binding_epoch,message_id,queue_id,terminal_outcome,cleanup_owed,created_at,updated_at)
   VALUES ('${id}','fixture','bot','thread','send-${id}','fp',0,0,'${phase}','${delivery}','exclude',1,1,${message === null ? "NULL" : `'${message}'`},${queue === null ? "NULL" : `'${queue}'`},${outcome === null ? "NULL" : `'${outcome}'`},0,1,2)`;
const UNKNOWN_RECEIPT = ATTEMPT("a-u", "terminal", "completed", "uncertain");
const ABANDONED = ATTEMPT("a-u", "terminal", "abandoned_uncertain", "submitted");
const UNKNOWN_MARK = `INSERT INTO send_replay_exclusions(thread_id,message_id,attempt_id,reason,revision) VALUES ('thread','m-u',NULL,'uncertain',1)`;
// W-L: a send that failed before the engine was asked, its line still in the conversation, kept from the bot only by its mark
const FAILED_LINE = `${ATTEMPT("a-l", "terminal", "failed", "not_submitted", null, "m-failed")}; ${LINE("thread", "m-failed")}; ${MARK("thread", "m-failed")}`;
// W-O: the open-work lines of the rule other than W1's open receipt, each on a receipt already ended
const BINDING = `${ATTEMPT("a-o", "terminal", "completed")}; INSERT INTO send_attempt_bindings(attempt_id,binding_epoch,generation,provider_instance_id,provider_turn_id,session_id,released_writes,invocation_released,sealed,active,thread_id) VALUES ('a-o',1,'g1','verification',NULL,NULL,0,0,0,1,'thread')`;
const CLEANUP = `${ATTEMPT("a-o", "terminal", "completed")}; INSERT INTO turn_cleanup_owed(thread_id,generation,kind,attempt_id,provider_turn_id,terminal_revision,status) VALUES ('thread','g1','tools','a-o',NULL,1,'pending')`;
// the chip row: a refused send the owner still sees, whose Send again was already pressed and done (its replacement receipt ended too)
const CHIP = `INSERT INTO owner_sends(kind,owner_id,thread_id,send_id,queue_id,fingerprint,text,status,created_at,updated_at) VALUES ('bot','fixture','thread','send-chip','queue-chip','digest','words','refused',1,2);
  ${ATTEMPT("a-chip", "terminal", "refused", "not_submitted", "queue-chip")}; ${ATTEMPT("a-again", "terminal", "completed")};
  INSERT INTO send_actions(owner_id,action_id,bot_id,thread_id,kind,target_attempt_id,target_revision,target_binding_epoch,fingerprint,replacement_attempt_id,replacement_send_id,status,created_at)
  VALUES ('fixture','act-1','bot','thread','resend','a-chip',1,1,'fp','a-again','send-a-again','done',3)`;
const heldRows = [
  ["W-U uncertain receipt", 13, "send-unknown", UNKNOWN_RECEIPT],
  ["W-U abandoned_uncertain receipt", 13, "send-unknown", ABANDONED],
  ["W-U uncertain mark", 13, "send-unknown", UNKNOWN_MARK],
  ["W-11 uncertain receipt", 11, "send-unknown", UNKNOWN_RECEIPT],
  ["W-12 uncertain receipt", 12, "send-unknown", UNKNOWN_RECEIPT],
  ["W-L failed line", 13, "send-unsent", FAILED_LINE],
  ["W-O active binding", 13, "send-open", BINDING],
  ["W-O owed cleanup", 13, "send-open", CLEANUP],
  ["W-O done Send again on a refused chip", 13, "send-open", CHIP],
] as const;
it.each(heldRows.flatMap(row => [10, 1000].map(count => [...row, count] as const)))(
  "stepsettled %s: target %i refuses with %s (%#)", async (row, to, reason, rows, count) => {
  const data = await home(rows, count);
  const file = join(data, "messages.db");
  const before = sqliteFilesDigest(file);
  expect(await stepBack(data, to), `stepsettled ${row}: ${reason} is the reason given`).toBe(`DOWNGRADE_WORK_PENDING/${reason}`);
  expect(sqliteFilesDigest(file), `stepsettled ${row}: the refusal leaves messages.db and its -wal as they were`).toBe(before);
});

it.each([11, 12, 13].flatMap(target => [10, 1000].map(count => ({ target, count }))))(
  "stepsettled finished-send W-11/W-12/W3: target $target with $count finished sends", async ({ target, count }) => {
    const data = await home("SELECT 1", count);
    expect(await stepBack(data, target), "finished sends leave no open work").toBe("downgraded");
    using db = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('send_attempts','send_attempt_bindings','send_actions','send_replay_exclusions','send_replay_epochs','turn_cleanup_owed','send_retirement_keys','retired_send_ids')").all(),
      "finished-send custody tables are all removed").toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM owner_sends WHERE status='delivered'").get()?.n).toBe(count);
    if (target === 13) expect(await checkedBy118(data, join(data, ".."))).toBe("accepted");
  });

it("stepsettled W-10: even one finished receipt still refuses the step to 1.0.2", async () => {
  const data = await home("SELECT 1", 1);
  const before = sqliteFilesDigest(join(data, "messages.db"));
  expect(await stepBack(data, 10)).toBe("DOWNGRADE_WORK_PENDING/undefined");
  expect(sqliteFilesDigest(join(data, "messages.db"))).toBe(before);
});

it.each([10, 1000])("stepsettled W-F: a real retirement refuses alongside %i finished sends", async count => {
  const data = await home(db => {
    const receipts = new SendAttemptStore(db);
    const scope = { ownerId: "forgotten", botId: "forgotten", threadId: "removed-thread" };
    const receipt = receipts.create({ ...scope, sendId: "retired-fixture", fingerprint: "removed" });
    receipts.retireThread(scope, () => {}, () => {
      db.prepare("DELETE FROM messages WHERE thread_id=?").run(receipt.threadId);
    });
    expect(receipts.readAttempt(scope, receipt.sendId)).toEqual({ kind: "retired" });
  }, count);
  const file = join(data, "messages.db");
  const before = sqliteFilesDigest(file);
  expect(await stepBack(data), "stepsettled W-F: the retired send refuses").toBe("DOWNGRADE_WORK_PENDING/send-forgotten");
  expect(sqliteFilesDigest(file)).toBe(before);
});

it.each([10, 1000])("stepsettled W-O chip: after Dismiss the second run goes through with %i finished sends", async count => {
  const data = await home(CHIP, count);
  expect(await stepBack(data), "stepsettled W-O chip: first run refused").toBe("DOWNGRADE_WORK_PENDING/send-open");
  const db = new DatabaseSync(join(data, "messages.db"));
  try { expect(new SendStore(() => db).cancel("fixture", "queue-chip")?.status, "setup: Dismiss takes the chip away").toBe("cancelled"); }
  finally { db.close(); }
  expect(await stepBack(data), "stepsettled W-O chip: the run after Dismiss goes through").toBe("downgraded");
  expect(await checkedBy118(data, join(data, "..")), "stepsettled W-O chip: 1.0.18 accepts the stepped-back file").toBe("accepted");
});

// W-M: a voice reply in flight and an unknown-delivery send: the refusal comes before the speech mark is written, so "Nothing was changed" is true
it.each([10, 1000])("stepsettled W-M: reserved speech and unknown delivery with %i finished sends", async count => {
  const data = await home(`${UNKNOWN_RECEIPT};
    INSERT INTO speech_accounts(binding_id,credential_version,account_scope_id,plan_version,hold_until) VALUES ('binding','1','scope','plan',0);
    INSERT INTO speech_attempts(attempt_id,session_id,command_sequence,thread_id,message_id,generation_id,mode,revision,boot_id,reserved_at,account_scope_id,plan_version,state,outcome)
    VALUES ('speech-1','session',1,'thread','m-bot',NULL,'automatic',1,'boot',1,'scope','plan','reserved',NULL)`, count);
  const file = join(data, "messages.db");
  expect(existsSync(file), "setup: the file exists").toBe(true);
  const before = sqliteFilesDigest(file);
  const outcome = await stepBack(data);
  expect(sqliteFilesDigest(file), "stepsettled W-M: the speech attempt did not change database bytes").toBe(before);
  expect(outcome, "stepsettled W-M: send-unknown is the reason given").toBe("DOWNGRADE_WORK_PENDING/send-unknown");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    expect({ ...db.prepare("SELECT state, outcome FROM speech_attempts WHERE attempt_id='speech-1'").get() }, "stepsettled W-M: the speech mark was not written")
      .toEqual({ state: "reserved", outcome: null });
  } finally { db.close(); }
});
