// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Prepare to reinstall" (memory-downgrade --to 10) must hand 1.0.2 the messages.db schema a fresh 1.0.2 install has, every table and
// index included. testing/schema-1.0.2-fresh.json is sqlite_master of a fresh 1.0.2 install (afbf549ba started once on an empty data
// folder, then stopped), so this compares the downgrade's result with what 1.0.2 itself makes, never with the current code.
import { MEMORY_SCHEMA_VERSION } from "./memory/schema.ts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { ensureForgetTable } from "./harness/event-log.ts";
import { initializeImageOperations } from "./image-operations-schema.ts";
import { MEMORY_DOWNGRADE_GO_THROUGH_102, MEMORY_DOWNGRADE_GO_THROUGH_102_LINE, downgradeInstallationMemorySchema } from "./installation-memory-downgrade.ts";
import { DOWNGRADE_WORK_PENDING, downgradeCardTablesTo117 } from "./installation-app-schema-downgrade.ts";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { appendMessage, readThreadNewest } from "./message-db.ts";
import { OPTIONAL_INDEXES } from "./memory/optional-index.ts";
import { roomShare } from "./room-shares.ts";
import type { Message } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";
import { settleTestHandles } from "./test-handle-registry.ts";
import { withLegacyFixtureDb } from "./testing/approval-card.ts";
import { TURN_INTERRUPTED_NOTE } from "./turn-outcome.ts";
import { discardInboxProjection, fillInboxProjection, initializeInbox, isInboxProjectionObject } from "./inbox.ts";
import { initializeDelegationPacks } from "./delegation-pack/schema.ts";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { initializeReplySchema } from "./tts/reply-schema.ts";
import { initializeMailAccounts } from "./mailbox/accounts.ts";
import { initializeEmailTables } from "./email/email-store.ts";
import { initializeVenuePosts } from "./venue-post-held.ts";

type Row = { type: string; name: string; tbl_name: string; sql: string | null };
const fresh102 = (JSON.parse(readFileSync(join(import.meta.dirname, "testing", "schema-1.0.2-fresh.json"), "utf8")) as { objects: Row[] }).objects;
/** The optional indexes 1.0.2 builds in an idle window after start (not yet there on a fresh install), with the text 1.0.2 gives them. */
const IDLE_BUILT_BY_102 = ["memory_disclosures_live", "memory_records_pinned"];

const key = (row: Row) => `${row.type}:${row.name}`;
const text = (row: Row) => `${row.tbl_name} ${(row.sql ?? "").replace(/\s+/g, " ")}`;
function schemaOf(file: string): Row[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master").all() as Row[]; } finally { db.close(); }
}
/** Every object fresh 1.0.2 has that the file lacks, every object the file has that fresh 1.0.2 lacks, and every shared one whose text differs. */
function against102(rows: Row[]) {
  const want = new Map(fresh102.map(row => [key(row), row])), have = new Map(rows.map(row => [key(row), row]));
  return {
    missing: [...want.keys()].filter(name => !have.has(name)).sort(),
    extra: [...have.keys()].filter(name => !want.has(name)).sort(),
    differ: [...have.keys()].filter(name => want.has(name) && text(have.get(name)!) !== text(want.get(name)!)).sort(),
  };
}
/** A 1.0.3 file as a 1.0.3 start leaves it (the database plus the tables the image recovery and the event log make at start), with the
 *  optional indexes it builds (eager ones, or every one) made too. closeDatabase stops the checkpointer without waiting (wal3), so it is
 *  waited out here: a later connection must not meet its lock (seen as "database is locked" on a loaded host). */
async function file103(indexes: "eager" | "all") {
  const db = database();
  initializeImageOperations(db);
  ensureForgetTable(db);
  const table = db.prepare("SELECT 1 AS present FROM sqlite_schema WHERE type='table' AND name=?");
  for (const index of OPTIONAL_INDEXES) if ((indexes === "all" || index.eager) && table.get(index.table)) db.exec(index.sql);
  closeDatabase();
  await stopWalMaintenance();
  // The search-index worker also owns this file. Join every fixture handle
  // before opening the independent schema reader; closing WAL alone races it.
  await settleTestHandles(DATA_DIR);
}

beforeEach(async () => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterEach(async () => { closeDatabase(); });

it.each([10, 12, 13] as const)("T-SCHEMA-DOWNGRADE: removes delegation packs at target %s; mutant omits the removal step", async target => {
  const db = database();
  initializeDelegationPacks(db);
  db.exec("INSERT INTO delegation_packs(id,delegation_id,source_thread_id,source_bot_id,target_bot_id,refs,cut_at,created_at) VALUES('pack','job','source','sable','ember','[]',1,1)");
  db.exec("INSERT INTO highlevel_thread_marks(thread_id,marked_at) VALUES('source',1)");
  closeDatabase();
  await stopWalMaintenance();
  const file = join(DATA_DIR, "messages.db");
  expect(schemaOf(file).filter(row => row.tbl_name === "delegation_packs").map(row => row.name)).toEqual(expect.arrayContaining(["delegation_packs", "delegation_packs_source", "delegation_packs_destination"]));
  expect(await downgradeInstallationMemorySchema(DATA_DIR, target)).toMatchObject({ status: "downgraded", to: target });
  expect(schemaOf(file).filter(row => row.tbl_name === "delegation_packs")).toEqual([]);
  expect(schemaOf(file).filter(row => row.tbl_name === "highlevel_thread_marks")).toEqual([]);
  expect(await downgradeInstallationMemorySchema(DATA_DIR, target)).toMatchObject({ to: target });
  expect(schemaOf(file).filter(row => row.tbl_name === "delegation_packs")).toEqual([]);
  expect(schemaOf(file).filter(row => row.tbl_name === "highlevel_thread_marks")).toEqual([]);
  expect(database().prepare("SELECT COUNT(*) AS n FROM delegation_packs").get()).toEqual({ n: 0 });
});

it("the fixture is a fresh 1.0.2 install: the branch, line and card indexes and the eager memory indexes are there, no 1.0.3 object is", async () => {
  const names = new Set(fresh102.map(key));
  for (const name of ["table:seg", "table:line", "table:open_card", "table:keyed_card", "table:thread_key", "table:transcript_index_state", "index:seg_attach", "index:keyed_card_family", "index:memory_records_canon", "index:memory_details_identity", "index:memory_records_waiting_review"]) expect(names.has(name), name).toBe(true);
  for (const name of ["index:messages_thread_seq", "index:messages_id", "table:memory_revoke_fold", "table:memory_record_keys", "table:memory_session_incarnation"]) expect(names.has(name), name).toBe(false);
});

it("a 1.0.3 file differs from fresh 1.0.2 before the downgrade (the comparison sees it)", async () => {
  await file103("eager");
  const { extra } = against102(schemaOf(join(DATA_DIR, "messages.db")));
  expect(extra).toEqual(expect.arrayContaining(["index:messages_thread_seq", "table:memory_record_keys"]));
});

const roomTargets = [10, 12] as const;
const pendingPosts = ["held", "posting"];

function insertPendingPost(db: DatabaseSync, state: string) {
  db.prepare(`INSERT INTO venue_posts (id,bot_id,thread_id,origin,request_message_id,request_hash,venue_id,target_thread_id,text,stable_id,lineage,state,created_at,updated_at)
    VALUES ('post','bot','thread','owner','request','hash','room','target','words','stable','{}',?,1,1)`).run(state);
}

async function roomPolicyFixture(state: string) {
  const db = database();
  if (pendingPosts.includes(state)) {
    insertPendingPost(db, state);
  } else {
    db.prepare(`INSERT INTO room_shares (id,bot_id,room_id,room_thread_id,origin_thread_id,query,excerpts,excerpts_hash,nonce,status,stable_id,created_at,expires_at)
      VALUES ('share','bot','room','target','thread','query','[]','hash','nonce',?,'stable',1,2)`).run(state);
  }
  closeDatabase();
  await stopWalMaintenance();
  await settleTestHandles(DATA_DIR);
  return join(DATA_DIR, "messages.db");
}

const postTargets = [1, ...roomTargets] as const;
it.each(pendingPosts.flatMap(state => postTargets.map(target => ({ state, target }))))("refuses a $state room post at target $target without changing the database", async ({ state, target }) => {
  const file = join(DATA_DIR, "messages.db");
  const db = new DatabaseSync(file);
  try {
    initializeVenuePosts(db);
    insertPendingPost(db, state);
    db.exec("CREATE TABLE fixture_note (text TEXT NOT NULL); INSERT INTO fixture_note VALUES ('keep this note')");
  } finally { db.close(); }
  const before = readFileSync(file);
  await expect(downgradeInstallationMemorySchema(DATA_DIR, target, target === 1 ? { testOnlyBefore102: true } : {})).rejects.toThrow(expect.objectContaining({
    code: DOWNGRADE_WORK_PENDING, message: "You have 1 post from a bot still waiting for your answer. Post or decline it, then try again.",
  }));
  expect(readFileSync(file)).toEqual(before);
  const unchanged = new DatabaseSync(file, { readOnly: true });
  try { expect(unchanged.prepare("SELECT text FROM fixture_note").all()).toEqual([{ text: "keep this note" }]); }
  finally { unchanged.close(); }
});

it.each([...pendingPosts, "pending", "sharing"].flatMap(state => roomTargets.map(target => ({ state, target }))))("applies the room policy to $state at target $target", async ({ state, target }) => {
  const file = await roomPolicyFixture(state);
  const before = readFileSync(file);
  await expect(downgradeInstallationMemorySchema(DATA_DIR, 1)).rejects.toThrow(expect.objectContaining({
    code: MEMORY_DOWNGRADE_GO_THROUGH_102, message: MEMORY_DOWNGRADE_GO_THROUGH_102_LINE,
  }));
  expect(readFileSync(file)).toEqual(before);
  if (pendingPosts.includes(state)) {
    const finished = new DatabaseSync(file);
    try { finished.exec("UPDATE venue_posts SET state='declined'"); } finally { finished.close(); }
  }
  expect(await downgradeInstallationMemorySchema(DATA_DIR, target)).toMatchObject({ status: "downgraded", to: target });
  expect(schemaOf(file).filter(row => row.tbl_name === "venue_posts" || row.tbl_name === "room_shares")).toEqual([]);
});

const downgradeTo102 = () => installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "10"]);

it("memory-downgrade --to 10 leaves sqlite_master exactly a fresh 1.0.2 install's: every table and index, each with 1.0.2's text", async () => {
  await file103("eager");
  // the owner-pin index is made at every open from 1.0.15 (MEM-PIN-INDEX-BOOT): it is 1.0.2's own idle-built index, kept with 1.0.2's text
  const kept = { missing: [], extra: ["index:memory_records_pinned"], differ: [] };
  expect(await downgradeTo102()).toMatchObject({ status: "downgraded", to: 10 });
  expect(against102(schemaOf(join(DATA_DIR, "messages.db")))).toEqual(kept);
  // a second run changes nothing
  expect(await downgradeTo102()).toMatchObject({ to: 10 });
  expect(against102(schemaOf(join(DATA_DIR, "messages.db")))).toEqual(kept);
});

// H41: a mailbox's tables (server/mailbox/accounts.ts) are 1.0.26 objects. 1.0.2's database check refuses an object it does not know, so
// they leave on every supported downgrade and no mailbox object is left for it to refuse.
it("memory-downgrade --to 10 after a mailbox was connected leaves no mailbox table behind", async () => {
  initializeMailAccounts(database());
  await file103("eager");
  const file = join(DATA_DIR, "messages.db");
  expect(schemaOf(file).map(key)).toEqual(expect.arrayContaining(["table:mail_accounts", "table:mail_send_commits"]));
  expect(await downgradeTo102()).toMatchObject({ status: "downgraded", to: 10 });
  expect(schemaOf(file).map(key).filter(name => /mail_accounts|mail_send_commits/.test(name))).toEqual([]);
});

// H41: the SMTP commit mark is the only record that a mailbox email may already have gone out. The downgrade drops it with the mailbox tables, so an
// unfinished mailbox email refuses every target, leaving every byte as it was; on the next start it would read "Not sent. Send it again".
it.each([10, 12, 13])("memory-downgrade --to %i refuses while a mailbox email is unfinished, and goes on once it is", async to => {
  const db = database();
  initializeEmailTables(db);
  initializeMailAccounts(db);
  db.prepare(`INSERT INTO email_sends (send_id,bot_id,generation,thread_id,inbox_id,kind,payload_hash,summary,idem_suffix,state,code,stop_requested,owner_sent,revision,attempts,
    message_id,reconcile_step,created_at,updated_at,dispatched_at) VALUES ('send-1','bot-1',1,'thread-1','mbx_fixture','new','hash','{"from":"bot@example.invalid"}',0,
    'dispatching',NULL,0,0,1,'[]','<fixture@example.invalid>',0,1,1,1)`).run();
  db.prepare("INSERT INTO mail_send_commits VALUES ('send-1','mbx_fixture',1)").run();
  closeDatabase();
  await stopWalMaintenance();
  const file = join(DATA_DIR, "messages.db");
  const before = readFileSync(file);
  const run = () => installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", String(to)]);
  await expect(run()).rejects.toThrow(expect.objectContaining({ code: DOWNGRADE_WORK_PENDING }));
  expect(readFileSync(file)).toEqual(before);
  const finished = new DatabaseSync(file);
  try { finished.exec("UPDATE email_sends SET state='unknown_expired', code='mailbox_maybe_sent'"); } finally { finished.close(); }
  await expect(run()).rejects.toThrow(expect.objectContaining({ code: DOWNGRADE_WORK_PENDING }));
  const settled = new DatabaseSync(file);
  try { settled.exec("UPDATE email_sends SET state='declined'"); } finally { settled.close(); }
  await expect(run()).resolves.toMatchObject({ status: "downgraded", to });
  expect(schemaOf(file).map(key).filter(name => /mail_accounts|mail_send_commits/.test(name))).toEqual([]);
});

it.each([false, true])("direct Stop before reinstalling 1.0.2 (send custody=%s)", async withSend => {
  const fixture = await launchVerificationServer({});
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    const post = (path: string, body: unknown) => fetch(fixture.info.url + path, { method: "POST",
      headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret },
      body: JSON.stringify(body) });
    expect((await post("/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const { bot } = await (await post("/api/bots", { name: "Downgrade fixture" })).json() as { bot: { id: string; threadId: string } };
    if (withSend) {
      const text = "__fixture_hold_authority__ Stop before reinstall";
      expect((await post(`/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
      await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(text), { timeout: 15_000 }).toBe(true);
    }
    expect((await post(`/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
    await fixture.stop();
    const file = join(fixture.info.dataDir, "messages.db");
    const before = new DatabaseSync(file, { readOnly: true });
    try {
      expect(before.prepare("SELECT epoch FROM owner_limit_epochs WHERE thread_id=?").get(bot.threadId)).toEqual({ epoch: 1 });
      expect(before.prepare("SELECT phase, delivery, terminal_outcome FROM send_attempts WHERE thread_id=?").all(bot.threadId))
        .toEqual(withSend ? [{ phase: "terminal", delivery: "submitted", terminal_outcome: "stopped" }] : []);
    }
    finally { before.close(); }
    const bytes = readFileSync(file);
    const downgrade = installationRecoveryCommand(["memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "10"]);
    if (withSend) {
      await expect(downgrade).rejects.toMatchObject({ code: DOWNGRADE_WORK_PENDING });
      expect(readFileSync(file).equals(bytes)).toBe(true);
    } else {
      await expect(downgrade).resolves.toMatchObject({ status: "downgraded", to: 10 });
      const objects = schemaOf(file).map(key);
      expect(objects).not.toContain("table:owner_limit_epochs");
      expect(objects).not.toContain("table:send_attempts");
    }
  } finally { await fixture.close(); }
}, 90_000);

it.each([
  ["epoch linked to an open approval", `
    INSERT INTO owner_limit_epochs VALUES ('fixture-thread', 1);
    INSERT INTO approval_records(id, source_kind, thread_id, request_key, request_id, bot_id, actor_kind, actor_via, level, why,
      evidence, registration_hash, deny_rev, input_hash, action_hash, chat_message_id, state, created_at)
    VALUES('fixture-approval','engine','fixture-thread','fixture-item','fixture-request','fixture-bot','owner','owner-typed','ask',
      'base','{}','fixture-registration','[]','fixture-input','fixture-action','fixture-message','open',1);
    UPDATE approval_records SET service='event-limit' WHERE id='fixture-approval'
  `],
  ["application", "INSERT INTO owner_limit_applications VALUES ('fixture-source', 'fixture-thread', 1, 'submitted', '{}')"],
  // a card's epoch beside its still-open card (no Stop epoch, so only the card's own epoch can refuse; r6: a settled card's epoch does not)
  ["approval", `
    INSERT INTO owner_limit_card_epochs VALUES ('fixture-card', 'fixture-thread', 1);
    INSERT INTO approval_records(id, source_kind, thread_id, request_key, request_id, bot_id, actor_kind, actor_via, level, why,
      evidence, registration_hash, deny_rev, input_hash, action_hash, chat_message_id, state, created_at)
    VALUES('fixture-card','engine','fixture-thread','fixture-item','fixture-request','fixture-bot','owner','owner-typed','ask',
      'base','{}','fixture-registration','[]','fixture-input','fixture-action','fixture-message','open',1)
  `],
  ["failover", "INSERT INTO limit_failover_rows VALUES ('fixture-row', 'fixture-send', '{}')"],
])("refuses a downgrade to 1.0.2 before changing the database with an owner-limit %s", async (_kind, insert) => {
  const db = database();
  db.exec(insert);
  closeDatabase();
  await stopWalMaintenance();
  await settleTestHandles(DATA_DIR);
  const file = join(DATA_DIR, "messages.db");
  const before = readFileSync(file);
  await expect(downgradeTo102()).rejects.toMatchObject({ code: DOWNGRADE_WORK_PENDING });
  expect(readFileSync(file)).toEqual(before);
});

// r6: every limit card leaves its epoch for good; once the card is settled the epoch alone never holds the step back to 1.0.2
it("steps back to 1.0.2 over a settled limit card's epoch", async () => {
  const db = database();
  db.exec(`INSERT INTO owner_limit_card_epochs VALUES ('fixture-card', 'fixture-thread', 1);
    INSERT INTO approval_records(id, source_kind, thread_id, request_key, request_id, bot_id, actor_kind, actor_via, level, why,
      evidence, registration_hash, deny_rev, input_hash, action_hash, chat_message_id, state, created_at)
    VALUES('fixture-card','engine','fixture-thread','fixture-item','fixture-request','fixture-bot','owner','owner-typed','ask',
      'base','{}','fixture-registration','[]','fixture-input','fixture-action','fixture-message','open',1);
    UPDATE approval_records SET state='answered', settled_at=2 WHERE id='fixture-card'`);
  closeDatabase();
  await stopWalMaintenance();
  await settleTestHandles(DATA_DIR);
  await expect(downgradeTo102(), "R6 CARDSETTLED102 the step back to 1.0.2 over a settled card's epoch").resolves.toMatchObject({ ok: true, status: "downgraded" });
});

it("keeps the indexes 1.0.2 builds when idle, and the fill places of the derived tables, so 1.0.2 reads no history again", async () => {
  await file103("all");
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try { db.exec("INSERT OR REPLACE INTO transcript_index_state(name, done, cursor, skipped) VALUES ('open_card', 1, 7, 0), ('search_fts', 1, 7, 0), ('seq', 1, 7, 0)"); } finally { db.close(); }
  expect(await downgradeTo102()).toMatchObject({ status: "downgraded", to: 10 });
  // the only objects beyond a fresh install are 1.0.2's own idle-built indexes
  expect(against102(schemaOf(join(DATA_DIR, "messages.db")))).toEqual({ missing: [], extra: IDLE_BUILT_BY_102.map(name => `index:${name}`).sort(), differ: [] });
  const after = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try {
    // 1.0.2's fill places stay; 1.0.3's own (the seq walk) leaves with its column
    expect(after.prepare("SELECT name FROM transcript_index_state WHERE name IN ('open_card','search_fts','seq') ORDER BY name").all().map(row => row.name)).toEqual(["open_card", "search_fts"]);
  } finally { after.close(); }
});

it("room downgrade holds the writer lock before inspecting pending deliveries", async () => {
  const file = join(DATA_DIR, "room-lock.db");
  const db = new DatabaseSync(file), peer = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE venue_posts(state TEXT); INSERT INTO venue_posts VALUES('declined')");
    peer.exec("PRAGMA busy_timeout=0");
    const prepare = db.prepare.bind(db);
    let blocked = false;
    db.prepare = ((sql: string) => {
      if (sql.includes("SELECT COUNT(*) AS n FROM venue_posts")) {
        try { peer.exec("UPDATE venue_posts SET state='held'"); }
        catch (error) {
          expect(String(error)).toMatch(/locked|busy/i);
          blocked = true;
        }
      }
      return prepare(sql);
    }) as typeof db.prepare;
    downgradeCardTablesTo117(db);
    expect(blocked).toBe(true);
    expect(db.isTransaction).toBe(false);
    expect(peer.prepare("SELECT name FROM sqlite_schema WHERE name='venue_posts'").all()).toEqual([]);
  } finally { db.close(); peer.close(); }
});

it("room downgrade stays inside its caller's transaction and rolls back with it", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE venue_posts(state TEXT); INSERT INTO venue_posts VALUES('declined'); BEGIN IMMEDIATE");
    downgradeCardTablesTo117(db);
    expect(db.isTransaction).toBe(true);
    db.exec("ROLLBACK");
    expect(db.prepare("SELECT state FROM venue_posts").get()?.state).toBe("declined");
    db.exec("BEGIN IMMEDIATE; UPDATE venue_posts SET state='held'");
    expect(() => downgradeCardTablesTo117(db)).toThrow(expect.objectContaining({ code: DOWNGRADE_WORK_PENDING }));
    expect(db.isTransaction).toBe(true);
    expect(db.prepare("SELECT state FROM venue_posts").get()?.state).toBe("held");
    db.exec("ROLLBACK");
  } finally { db.close(); }
});

/** A Post in… post in the given state, as venue-post-held.ts writes it. */
function venuePost(id: string, state: string) {
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  db.exec("PRAGMA busy_timeout=5000");
  try {
    db.prepare("INSERT INTO venue_posts (id,bot_id,thread_id,origin,request_message_id,request_hash,venue_id,target_thread_id,text,stable_id,lineage,state,created_at,updated_at) VALUES (?,'b','t','bot','m','h','v','tt','the whole post the owner has not answered',?,'[]',?,1,1)").run(id, `s-${id}`, state);
  } finally { db.close(); }
}

describe.each(["held", "posting"])("a Post in… post that is %s", state => {
  let before: string[] = [];
  // Building the 1.0.3 file is preparation and has its own limit.
  beforeEach(async () => {
    await file103("eager");
    venuePost("p1", state);
    before = schemaOf(join(DATA_DIR, "messages.db")).map(key).sort();
  }, 150_000);
  it(`refuses, before any change, while a Post in… post is ${state}: the row is the only copy of the bot's full post`, async () => {
    let thrown: unknown;
    try { await downgradeInstallationMemorySchema(DATA_DIR, 10); } catch (error) { thrown = error; }
    expect(thrown).toMatchObject({ code: "DOWNGRADE_WORK_PENDING", message: "You have 1 post from a bot still waiting for your answer. Post or decline it, then try again." });
    expect(schemaOf(join(DATA_DIR, "messages.db")).map(key).sort()).toEqual(before);
    const check = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try { expect(check.prepare("SELECT state, text FROM venue_posts WHERE id='p1'").get()).toEqual({ state, text: "the whole post the owner has not answered" }); } finally { check.close(); }
  });
});

it("a 'shared' room share goes with the table, and after a re-upgrade the room line and its sharedFrom label are still read, with the ask card left to show the closed line", async () => {
  await file103("eager");
  const NOW = 1_790_000_000_000;
  appendMessage("rt", { id: "ask", role: "bot", kind: "text", text: "Dax asked you to share something from its chats.", at: NOW, roomShareId: "r1", murageLine: true } as Message);
  appendMessage("rt", { id: "line", role: "user", kind: "text", text: "> the shared words", at: NOW + 1, origin: "desktop", copyOf: { threadId: "ot", messageIds: ["x"] }, sharedFrom: { botId: "dax", shareId: "r1" } } as Message);
  database().prepare("INSERT INTO room_shares (id,bot_id,room_id,room_thread_id,origin_thread_id,query,excerpts,excerpts_hash,nonce,status,stable_id,created_at,expires_at) VALUES ('r1','dax','room','rt','ot','q','[]','h','n','shared','line',1,9999999999999)").run();
  closeDatabase();
  await stopWalMaintenance();
  expect(await downgradeInstallationMemorySchema(DATA_DIR, 10)).toMatchObject({ status: "downgraded", to: 10 });
  expect(new Set(schemaOf(join(DATA_DIR, "messages.db")).map(row => row.name)).has("room_shares")).toBe(false);
  // the 1.0.18 start again: the table is made empty, and the share row is not there to be read
  const db = database();
  expect(db.prepare("SELECT COUNT(*) AS n FROM room_shares").get()).toEqual({ n: 0 });
  expect(roomShare(db, "r1")).toBeNull();
  const lines = readThreadNewest("rt", 50)!.messages;
  expect(lines.find(line => line.id === "line")).toMatchObject({ text: "> the shared words", sharedFrom: { botId: "dax", shareId: "r1" }, copyOf: { threadId: "ot", messageIds: ["x"] } });
  // the ask card message stays and still points at the (now missing) row: RoomShareCard shows the closed line for that 404 (RoomShareCard.test.tsx)
  expect(lines.find(line => line.id === "ask")).toMatchObject({ roomShareId: "r1" });
});

it("goes back once every Post in… post is answered, and an open room-share draft (which every 1.0.18 start discards) does not hold it", async () => {
  await file103("eager");
  venuePost("p1", "posted");
  venuePost("p2", "declined");
  const db = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try { db.prepare("INSERT INTO room_shares (id,bot_id,room_id,room_thread_id,origin_thread_id,query,excerpts,excerpts_hash,nonce,status,stable_id,created_at,expires_at) VALUES ('r1','b','room','rt','ot','q','[]','h','n','pending','s',1,9999999999999)").run(); } finally { db.close(); }
  expect(await downgradeInstallationMemorySchema(DATA_DIR, 10)).toMatchObject({ status: "downgraded", to: 10 });
  const names = new Set(schemaOf(join(DATA_DIR, "messages.db")).map(row => row.name));
  for (const name of ["venue_posts", "venue_posts_open", "room_shares", "room_shares_status"]) expect(names.has(name), name).toBe(false);
});


const retainedAttempt = `INSERT INTO send_attempts(attempt_id,owner_id,bot_id,thread_id,send_id,fingerprint,isolated,queue_only,phase,delivery,replay_policy,revision,binding_epoch,terminal_outcome,terminal_at,cleanup_owed,created_at,updated_at)
  VALUES('held-attempt','fixture-owner','fixture-bot','fixture-thread','fixture-send','fixture-hash',0,0,'terminal','not_submitted','exclude',1,0,'failed',1,0,1,1)`;

it("target 6 refuses durable send custody before changing its schema or stamp", async () => {
  database().exec(retainedAttempt);
  closeDatabase(); await stopWalMaintenance();
  const file = join(DATA_DIR, "messages.db"), before = schemaOf(file);
  await expect(downgradeInstallationMemorySchema(DATA_DIR, 6, { testOnlyBefore102: true })).rejects.toThrow(expect.objectContaining({ code: DOWNGRADE_WORK_PENDING }));
  expect(schemaOf(file)).toEqual(before);
  const after = new DatabaseSync(file);
  try {
    expect(after.prepare("SELECT attempt_id,delivery FROM send_attempts").all()).toEqual([{ attempt_id: 'held-attempt', delivery: 'not_submitted' }]);
    expect(after.prepare("SELECT schema_version FROM memory_meta WHERE id=1").get()).toEqual({ schema_version: MEMORY_SCHEMA_VERSION });
  } finally { after.close(); }
});

it.each([
  ["attempt", retainedAttempt],
  ["binding", "INSERT INTO send_attempt_bindings VALUES ('attempt',1,'gen','provider',NULL,NULL,0,0,1,0,'thread')"],
  ["action", "INSERT INTO send_actions (owner_id,action_id,bot_id,thread_id,kind,target_attempt_id,target_revision,target_binding_epoch,fingerprint,status,created_at) VALUES ('owner','action','bot','thread','stop','attempt',1,1,'fixture','done',1)"],
  ["exclusion", "INSERT INTO send_replay_exclusions VALUES ('thread','message','attempt','failed',1)"],
  ["epoch", "INSERT INTO send_replay_epochs VALUES ('thread',1)"],
  ["cleanup", "INSERT INTO turn_cleanup_owed VALUES ('thread','gen','publication','attempt',NULL,1,'owner_stop')"],
  ["retirement key", "INSERT INTO send_retirement_keys VALUES ('key',1,'scope','00',1)"],
  ["retired send", "INSERT INTO retired_send_ids VALUES ('key',1,'digest','send',1)"],
])("1.0.2 recovery refuses a retained send %s even when it is the only custody row", async (_kind, insert) => {
  database().exec(insert);
  closeDatabase();
  await stopWalMaintenance();
  await settleTestHandles(DATA_DIR);
  const file = join(DATA_DIR, "messages.db"), before = readFileSync(file);
  await expect(downgradeTo102()).rejects.toMatchObject({ code: DOWNGRADE_WORK_PENDING });
  expect(readFileSync(file).equals(before)).toBe(true);
});

it("1.0.2 send custody refusal precedes recovery of reserved speech", async () => {
  const db = database();
  initializeReplySchema(db);
  db.exec(`
    ${retainedAttempt};
    INSERT INTO speech_accounts VALUES ('binding','version','scope','plan',0);
    INSERT INTO speech_attempts VALUES ('speech','session',1,'thread','message',NULL,'manual',1,'boot',1,'scope','plan','reserved',NULL)
  `);
  closeDatabase();
  await stopWalMaintenance();
  await settleTestHandles(DATA_DIR);
  const file = join(DATA_DIR, "messages.db"), before = readFileSync(file);
  const failure = await downgradeTo102().catch(error => error);
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(failure).toMatchObject({ code: DOWNGRADE_WORK_PENDING });
});

it("1.0.2 recovery sees custody committed only to a crash-left WAL", async () => {
  database();
  closeDatabase();
  await stopWalMaintenance();
  await settleTestHandles(DATA_DIR);
  const file = join(DATA_DIR, "messages.db"), wal = file + "-wal";
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0");
    db.exec(process.argv[2]);
    process.exit(0);
  `, file, retainedAttempt], { encoding: "utf8", windowsHide: true });
  expect(child.status, child.stderr).toBe(0);
  const before = readFileSync(file), beforeWal = readFileSync(wal);
  expect(beforeWal.length).toBeGreaterThan(32);
  await expect(downgradeTo102()).rejects.toMatchObject({ code: DOWNGRADE_WORK_PENDING });
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(readFileSync(wal).equals(beforeWal)).toBe(true);
});

it.each([12, 13])("target %s refuses and retains custody of a failed line still in a chat", async to => {
  const db = database();
  db.exec(retainedAttempt);
  db.exec(`INSERT INTO messages(thread_id,id,at,role,kind,text,json)
    VALUES ('fixture-thread','failed-line',1,'user','text','Fixture words','{}');
    INSERT INTO send_replay_exclusions VALUES ('fixture-thread','failed-line','held-attempt','not_submitted',1)`);
  closeDatabase();
  await stopWalMaintenance();
  await settleTestHandles(DATA_DIR);
  const file = join(DATA_DIR, "messages.db"), before = readFileSync(file);
  await expect(installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", String(to)]))
    .rejects.toMatchObject({ code: DOWNGRADE_WORK_PENDING, reason: "send-unsent" });
  expect(readFileSync(file)).toEqual(before);
  using after = new DatabaseSync(file, { readOnly: true });
  expect(after.prepare("SELECT attempt_id,delivery,terminal_outcome FROM send_attempts").all())
    .toEqual([{ attempt_id: "held-attempt", delivery: "not_submitted", terminal_outcome: "failed" }]);
});

it.each([12, 13])("target %s drops custody of a finished attempt whose line is gone", async to => {
  database().exec(retainedAttempt);
  closeDatabase();
  await stopWalMaintenance();
  await settleTestHandles(DATA_DIR);
  await expect(installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", String(to)])).resolves.toMatchObject({ to });
  expect(schemaOf(join(DATA_DIR, "messages.db")).some(row => row.name === "send_attempts")).toBe(false);
});

it.each([false, true].flatMap(cleaned => [10, 12, 13].map(target => ({ cleaned, target: target as 10 | 12 | 13 }))))("v5 upgrade then downgrade to $target restores v4 before legacy open (retired cleanup=$cleaned), preserving messages and snoozes", async ({ cleaned, target }) => {
  const db = database();
  discardInboxProjection(db);
  const projection = fresh102.filter(isInboxProjectionObject);
  for (const type of ["table", "index", "trigger"]) for (const row of projection) if (row.type === type && row.sql) db.exec(row.sql);
  db.exec("INSERT INTO inbox_projection_state(name,done,cursor) VALUES('layout',1,4),('inbox',1,0)");
  const message = { id: "kept", at: 100, role: "bot", kind: "options", text: "Preserved text", card: { requestId: "kept", tool: "request_user_input", question: "Pick?", options: ["One", "Two"] } };
  withLegacyFixtureDb(db, legacy => legacy.prepare("INSERT INTO messages(thread_id,id,at,role,kind,json) VALUES('thread','kept',100,'bot','options',?)").run(JSON.stringify(message)));
  const sourceKey = db.prepare("SELECT source_key FROM inbox_items WHERE message_id='kept'").get()!.source_key;
  db.prepare("INSERT INTO inbox_item_state(source_key,snoozed_until) VALUES(?,999999)").run(sourceKey);
  initializeInbox(db);
  fillInboxProjection(db);
  expect(db.prepare("SELECT cursor FROM inbox_projection_state WHERE name='layout'").get()).toEqual({ cursor: 5 });
  const interrupted = { id: "interrupted", at: 101, role: "bot", kind: "activity", murageLine: true, tool: { ok: false, name: TURN_INTERRUPTED_NOTE } };
  withLegacyFixtureDb(db, writer => writer.prepare("INSERT INTO messages(thread_id,id,at,role,kind,json) VALUES('thread','interrupted',101,'bot','activity',?)").run(JSON.stringify(interrupted)));
  const activity = "SELECT message_id FROM inbox_raw WHERE message_id='interrupted'";
  expect(db.prepare(activity).get()).toBeDefined();
  if (cleaned) for (const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'retired4_%'").all()) db.exec(`DROP TABLE ${row.name}`);
  else expect(db.prepare("SELECT 1 FROM retired4_inbox_items").get()).toBeDefined();
  closeDatabase(); await stopWalMaintenance(); await settleTestHandles(DATA_DIR);
  expect(await downgradeInstallationMemorySchema(DATA_DIR, target)).toMatchObject({ status: "downgraded", to: target });
  const legacy = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    expect(legacy.prepare("SELECT json FROM messages WHERE id='interrupted'").get()).toEqual({ json: JSON.stringify(interrupted) });
    expect(legacy.prepare(activity).get()).toBeUndefined();
    // Historical opens use IF NOT EXISTS: collisions must already be gone at success.
    expect(legacy.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'retired%'").all()).toEqual([]);
    const actual = (legacy.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master").all() as Row[]).filter(isInboxProjectionObject);
    expect(actual.map(key).sort()).toEqual(projection.map(key).sort());
    for (const row of projection) expect(text(actual.find(value => key(value) === key(row))!), row.name).toBe(text(row));
    for (const type of ["table", "index", "trigger"]) for (const row of projection) if (row.type === type && row.sql) legacy.exec(row.sql.replace(/^CREATE (TABLE|INDEX|TRIGGER) /, "CREATE $1 IF NOT EXISTS "));
    expect(legacy.prepare("SELECT json FROM messages WHERE id='kept'").get()).toEqual({ json: JSON.stringify(message) });
    expect(legacy.prepare("SELECT source_key,snoozed_until FROM inbox_item_state").all()).toEqual([{ source_key: sourceKey, snoozed_until: 999999 }]);
    expect(legacy.prepare("SELECT message_id,snoozed_until,title FROM inbox_items INDEXED BY inbox_items_v_all_4").all()).toEqual([{ message_id: "kept", snoozed_until: 999999, title: "Approval requested" }]);
    const pending = { id: "native-question", at: 200, role: "bot", kind: "options", card: { requestId: "native", tool: "request_user_input", question: "Pick?", options: ["One", "Two"] } };
    legacy.prepare("INSERT INTO messages(thread_id,id,at,role,kind,json) VALUES('thread',?,200,'bot','options',?)").run(pending.id, JSON.stringify(pending));
    expect(legacy.prepare("SELECT kind_segment,title FROM inbox_items WHERE message_id=?").get(pending.id)).toEqual({ kind_segment: "approval", title: "Approval requested" });
    pending.card.options = ["Three", "Four"];
    legacy.prepare("UPDATE messages SET json=? WHERE id=?").run(JSON.stringify(pending), pending.id);
    expect(legacy.prepare("SELECT kind_segment,title FROM inbox_items WHERE message_id=?").get(pending.id)).toEqual({ kind_segment: "approval", title: "Approval requested" });
  } finally { legacy.close(); }
});
