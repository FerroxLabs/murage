// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Flux Memory spaces ledger (FLUX-SPACES-CAPTURE-FORGET-106 R4). Each bot's turns are captured into one Flux space,
// "bot:<hex HMAC of the bot id>", and every capture names its conversation in metadata.thread (hex HMAC of the thread id), so
// deleting a conversation asks Flux to forget that thread and deleting a bot deletes its space. This module keeps, in messages.db:
//   - the HMAC salt (made on first use, never leaves this computer);
//   - which (thread, key, space) each capture went to, with the bot and the thread tag, written BEFORE the request leaves;
//   - the receipts (source ids) Flux answered with, written after a 202;
//   - the forgets owed (a thread forget or a bot space DELETE), written in the deletion's own transaction (owner-deletions.ts);
//   - tombstones: a thread or space that is never captured again (permanent);
//   - the bot spaces Flux answered 429 memory_end_user_limit for, and the keys Flux Memory is off for.
// A key is only ever kept as a fingerprint. Names are computed once, at capture, and stored: a forget never recomputes them.
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

const DDL = [
  "CREATE TABLE IF NOT EXISTS flux_space_meta (id INTEGER PRIMARY KEY CHECK(id=1), salt TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS flux_key_off (key_fp TEXT PRIMARY KEY, code TEXT, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS flux_mem_used (thread_id TEXT NOT NULL, key_fp TEXT NOT NULL, space TEXT NOT NULL, bot_id TEXT NOT NULL DEFAULT '', thread_tag TEXT NOT NULL DEFAULT '', first_at INTEGER NOT NULL, PRIMARY KEY(thread_id, key_fp, space))",
  "CREATE TABLE IF NOT EXISTS flux_mem_receipt (space TEXT NOT NULL, key_fp TEXT NOT NULL, thread_id TEXT NOT NULL, source_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(space, key_fp, source_id))",
  "CREATE TABLE IF NOT EXISTS flux_mem_owed (space TEXT NOT NULL, key_fp TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('thread','bot')), thread_id TEXT NOT NULL DEFAULT '', thread_tag TEXT NOT NULL DEFAULT '', bot_id TEXT NOT NULL DEFAULT '', state TEXT NOT NULL CHECK(state IN ('owed','polling')), op_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, polls INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_status INTEGER, attempt TEXT, fallback_at INTEGER, PRIMARY KEY(space, key_fp, kind, thread_tag))",
  "CREATE TABLE IF NOT EXISTS flux_mem_tombstone (kind TEXT NOT NULL CHECK(kind IN ('thread','space')), subject TEXT NOT NULL, key_fp TEXT NOT NULL DEFAULT '', code TEXT, at INTEGER NOT NULL, attempt TEXT, PRIMARY KEY(kind, subject, key_fp))",
  "CREATE TABLE IF NOT EXISTS flux_mem_limit (space TEXT NOT NULL, key_fp TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(space, key_fp))",
  // a (space, key) Flux has answered a capture 2xx for: the route is proven there, so a later 404 can only mean the space is gone
  "CREATE TABLE IF NOT EXISTS flux_mem_proven (space TEXT NOT NULL, key_fp TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(space, key_fp))",
  // GAPCHECK row 5: a forgotten message of a captured thread; its turn captures (receipts naming the message or its turn) are forgotten by
  // id. A row that was sent stays as the marker a late capture of that message re-owes (noteFluxCaptureAccepted)
  "CREATE TABLE IF NOT EXISTS flux_mem_forget_msg (thread_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT NOT NULL DEFAULT '', after_at INTEGER, before_at INTEGER, state TEXT NOT NULL CHECK(state IN ('owed','sent')), attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_status INTEGER, PRIMARY KEY(thread_id, message_id))",
  "CREATE INDEX IF NOT EXISTS flux_mem_forget_msg_due ON flux_mem_forget_msg(state, next_at)",
  "CREATE INDEX IF NOT EXISTS flux_mem_owed_thread ON flux_mem_owed(kind, thread_id)",
  "CREATE INDEX IF NOT EXISTS flux_mem_owed_due ON flux_mem_owed(next_at, created_at)",
  "CREATE INDEX IF NOT EXISTS flux_mem_receipt_thread ON flux_mem_receipt(space, key_fp, thread_id, at, source_id)",
];

const tableExists = (db: DatabaseSync, name: string): boolean =>
  Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?").get(name));

/** Runs `work` atomically: a savepoint inside a caller's transaction, else its own. */
function atomically<T>(db: DatabaseSync, name: string, work: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? `SAVEPOINT ${name}` : "BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec(nested ? `RELEASE ${name}` : "COMMIT");
    return result;
  } catch (error) {
    try { db.exec(nested ? `ROLLBACK TO ${name}; RELEASE ${name}` : "ROLLBACK"); } catch { /* already ended */ }
    throw error;
  }
}

/** One-time step (R4.12.1): this branch's unreleased per-conversation `thread:` spaces each become a DELETE owed of that stored
 * space, and the old tables go, in one transaction. No release ever had them. */
function migrateOldTables(db: DatabaseSync, now: number): void {
  const hasUsed = tableExists(db, "flux_space_used"), hasOwed = tableExists(db, "flux_forget_owed"), hasGen = tableExists(db, "flux_space_gen");
  if (!hasUsed && !hasOwed && !hasGen) return;
  atomically(db, "flux_mem_migrate", () => {
    const owe = db.prepare(
      "INSERT OR IGNORE INTO flux_mem_owed(space, key_fp, kind, thread_id, thread_tag, bot_id, state, op_id, attempts, polls, next_at, created_at, attempt) " +
      "VALUES(?, ?, 'bot', '', '', '', 'owed', NULL, 0, 0, ?, ?, NULL)",
    );
    for (const table of [hasUsed ? "flux_space_used" : null, hasOwed ? "flux_forget_owed" : null]) {
      if (!table) continue;
      for (const row of db.prepare(`SELECT DISTINCT space, key_fp FROM ${table}`).all() as Array<{ space: string; key_fp: string }>) {
        owe.run(String(row.space), String(row.key_fp), now, now);
      }
    }
    for (const table of ["flux_space_used", "flux_space_gen", "flux_forget_owed"]) db.exec(`DROP TABLE IF EXISTS ${table}`);
  });
}

const ready = new WeakSet<DatabaseSync>();
export function initializeFluxSpaces(db: DatabaseSync, now: number = Date.now()): void {
  if (ready.has(db)) return;
  for (const statement of DDL) db.exec(statement);
  // GAPCHECK row 5: a receipt names the owner message and the turn it captured (empty on receipts written before this build)
  const columns = new Set((db.prepare("PRAGMA table_info(flux_mem_receipt)").all() as Array<{ name: string }>).map((c) => String(c.name)));
  for (const name of ["message_id", "turn_id"]) if (!columns.has(name)) db.exec(`ALTER TABLE flux_mem_receipt ADD COLUMN ${name} TEXT NOT NULL DEFAULT ''`);
  // the forget table of the earlier 1.0.24 build had no turn window: rebuilt into the current layout (the snapshot registry knows one layout), rows kept
  const forgetColumns = new Set((db.prepare("PRAGMA table_info(flux_mem_forget_msg)").all() as Array<{ name: string }>).map((c) => String(c.name)));
  if (!forgetColumns.has("after_at") || !forgetColumns.has("before_at")) {
    const create = DDL.find((statement) => statement.includes("TABLE IF NOT EXISTS flux_mem_forget_msg (")) as string;
    atomically(db, "flux_mem_forget_rebuild", () => {
      db.exec("ALTER TABLE flux_mem_forget_msg RENAME TO flux_mem_forget_msg_old");
      db.exec(create);
      db.exec("INSERT INTO flux_mem_forget_msg(thread_id, message_id, turn_id, state, attempts, next_at, created_at, last_status) SELECT thread_id, message_id, turn_id, state, attempts, next_at, created_at, last_status FROM flux_mem_forget_msg_old");
      db.exec("DROP TABLE flux_mem_forget_msg_old");
      db.exec("DROP INDEX IF EXISTS flux_mem_forget_msg_due");
      db.exec("CREATE INDEX flux_mem_forget_msg_due ON flux_mem_forget_msg(state, next_at)");
    });
  }
  db.exec("CREATE INDEX IF NOT EXISTS flux_mem_receipt_msg ON flux_mem_receipt(thread_id, message_id)");
  db.exec("CREATE INDEX IF NOT EXISTS flux_mem_receipt_turn ON flux_mem_receipt(thread_id, turn_id)");
  migrateOldTables(db, now);
  // inside a transaction the tables are only kept if it commits: remembered only outside one
  if (!db.isTransaction) ready.add(db);
}

/** The space charset FluxMain accepts. */
export const FLUX_SPACE = /^[A-Za-z0-9._:#-]{1,128}$/;
/** Forgets owed become due this long after the deletion commits (a capture in flight gets to settle first). */
export const FLUX_FORGET_GRACE_MS = 10_000;
export const FLUX_CAPTURE_TIMEOUT_MS = 30_000;
/** A bot space Flux answered 429 memory_end_user_limit for is looked at again after this long, with one real turn. */
export const FLUX_LIMIT_RECHECK_MS = 24 * 60 * 60_000;
const SOURCE_ID = /^[A-Za-z0-9._:-]{1,200}$/;

/** A key's fingerprint: what the ledger keeps instead of the key. */
export function fluxKeyFingerprint(key: string): string {
  return createHash("sha256").update(`murage-flux-key:${key}`).digest("hex").slice(0, 32);
}

function salt(db: DatabaseSync): string {
  initializeFluxSpaces(db);
  const row = db.prepare("SELECT salt FROM flux_space_meta WHERE id=1").get() as { salt?: string } | undefined;
  if (typeof row?.salt === "string" && /^[0-9a-f]{64}$/.test(row.salt)) return row.salt;
  db.prepare("INSERT OR REPLACE INTO flux_space_meta(id, salt) VALUES(1, ?)").run(randomBytes(32).toString("hex"));
  return String((db.prepare("SELECT salt FROM flux_space_meta WHERE id=1").get() as { salt: string }).salt);
}

/** The bot's Flux space. A bot id cannot be read back from it. */
export function fluxBotSpace(db: DatabaseSync, botId: string): string {
  const space = `bot:${createHmac("sha256", salt(db)).update(`murage-bot\0${botId}`).digest("hex")}`;
  if (!FLUX_SPACE.test(space)) throw new Error("flux space out of charset");
  return space;
}

/** The conversation's tag in capture metadata. A thread id cannot be read back from it. */
export function fluxThreadTag(db: DatabaseSync, threadId: string): string {
  return createHmac("sha256", salt(db)).update(`murage-thread\0${threadId}`).digest("hex");
}

const tombstoned = (db: DatabaseSync, kind: "thread" | "space", subject: string, keyFp: string): boolean =>
  Boolean(db.prepare("SELECT 1 AS x FROM flux_mem_tombstone WHERE kind=? AND subject=? AND (key_fp=? OR key_fp='') LIMIT 1").get(kind, subject, keyFp));

/** Whether this thread may still be captured to Flux: no owner-deletion record, no thread tombstone and no thread forget owed. */
export function fluxThreadOpen(db: DatabaseSync, threadId: string): boolean {
  initializeFluxSpaces(db);
  if (tableExists(db, "owner_deleted_threads") && db.prepare("SELECT 1 AS x FROM owner_deleted_threads WHERE thread_id=?").get(threadId)) return false;
  if (db.prepare("SELECT 1 AS x FROM flux_mem_tombstone WHERE kind='thread' AND subject=? LIMIT 1").get(threadId)) return false;
  return !db.prepare("SELECT 1 AS x FROM flux_mem_owed WHERE kind='thread' AND thread_id=? LIMIT 1").get(threadId);
}

export interface FluxCaptureTarget { space: string; tag: string }

/** Written BEFORE a capture request leaves, in the same synchronous step as the checks: from here on deleting the thread owes a
 * thread forget in this space for this key, and deleting the bot owes a DELETE of this space. null (nothing may be sent) when the
 * bot or the thread is deleted, the space is tombstoned for this key, or the bot's space is at Flux's limit. Throws when the row
 * cannot be written. */
export function noteFluxSpaceUsed(db: DatabaseSync, threadId: string, botId: string, keyFp: string, now: number = Date.now()): FluxCaptureTarget | null {
  if (!botId || !fluxThreadOpen(db, threadId)) return null;
  if (tableExists(db, "owner_deleted_threads") && db.prepare("SELECT 1 AS x FROM owner_deleted_threads WHERE thread_id=?").get(`bot:${botId}`)) return null;
  const space = fluxBotSpace(db, botId);
  if (tombstoned(db, "space", space, keyFp)) return null;
  const limit = db.prepare("SELECT at FROM flux_mem_limit WHERE space=? AND key_fp=?").get(space, keyFp) as { at?: number } | undefined;
  if (limit && now - Number(limit.at) < FLUX_LIMIT_RECHECK_MS) return null;
  const tag = fluxThreadTag(db, threadId);
  db.prepare("INSERT OR IGNORE INTO flux_mem_used(thread_id, key_fp, space, bot_id, thread_tag, first_at) VALUES(?,?,?,?,?,?)").run(threadId, keyFp, space, botId, tag, now);
  return { space, tag };
}

// Keep uncertain sends separate from receipts. Only a receipt can authorize a read.
const attemptPrefix = (space: string, keyFp: string, tag?: string) =>
  `flux_attempt:${space}/${keyFp}${tag === undefined ? "" : "/" + tag}`;

export type FluxAttempt = (answer: "accepted" | "refused") => void;

export function noteFluxAttempt(db: DatabaseSync, threadId: string, keyFp: string, target: FluxCaptureTarget, messageId: string, turnId: string): FluxAttempt | null {
  if (db.prepare("SELECT 1 FROM flux_mem_forget_msg WHERE thread_id=? AND (message_id=? OR (turn_id<>'' AND turn_id=?))").get(threadId, messageId, turnId)) return null;
  const name = attemptPrefix(target.space, keyFp, target.tag) + "/" + JSON.stringify([messageId, turnId]);
  // Keep the latest request's deadline across restart, including a retry of an unanswered request.
  const deadline = Date.now() + FLUX_CAPTURE_TIMEOUT_MS;
  const created = db.prepare("INSERT OR IGNORE INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,0,?,0)").run(name, deadline).changes;
  if (!created) db.prepare("UPDATE transcript_index_state SET cursor=? WHERE name=?").run(deadline, name);
  return answer => {
    // A refusal only settles its own request. An earlier unanswered attempt may have landed.
    if (created || answer === "accepted") db.prepare("DELETE FROM transcript_index_state WHERE name=?").run(name);
  };
}

export function fluxAttemptPending(db: DatabaseSync, space: string, keyFp: string, tag?: string, messageId?: string, turnId?: string): boolean {
  return attemptDeadline(db, space, keyFp, tag, messageId, turnId) !== null;
}

function attemptDeadline(db: DatabaseSync, space: string, keyFp: string, tag?: string, messageId?: string, turnId?: string): number | null {
  if (!tableExists(db, "transcript_index_state")) return null;
  const prefix = attemptPrefix(space, keyFp, tag);
  let deadline: number | null = null;
  for (const row of db.prepare("SELECT name,cursor FROM transcript_index_state WHERE name>=? AND name<?").iterate(prefix + "/", prefix + "0")) {
    if (!messageId) return Number(row.cursor);
    const [message, turn] = JSON.parse(String(row.name).slice(prefix.length + 1));
    if (message === messageId || (turnId && turn === turnId)) deadline = Math.max(deadline ?? 0, Number(row.cursor));
  }
  return deadline;
}

/** Re-owe at once (a 2xx landed for a space or thread already tombstoned): a DONE can never stand on a forget sent before it. */
const REOWE =
  "INSERT INTO flux_mem_owed(space, key_fp, kind, thread_id, thread_tag, bot_id, state, op_id, attempts, polls, next_at, created_at, attempt) " +
  "VALUES(?, ?, ?, ?, ?, ?, 'owed', NULL, 0, 0, ?, ?, NULL) " +
  "ON CONFLICT(space, key_fp, kind, thread_tag) DO UPDATE SET state='owed', op_id=NULL, next_at=excluded.next_at";

/** Flux accepted a capture (2xx). The receipt is kept (the ids fallback forgets it); a limit on the space is lifted; the route is
 * proven for this space and key. A 2xx that lands for a tombstoned space or thread re-owes the shred or the thread forget now, and
 * the answer is true then, so the caller wakes the forget worker (Astra M1: an idle worker would otherwise sleep on it). */
export function noteFluxCaptureAccepted(db: DatabaseSync, input: { threadId: string; botId: string; keyFp: string; space: string; tag: string; sourceId: unknown; messageId?: string; turnId?: string; settleAttempt?: FluxAttempt }, now: number = Date.now()): boolean {
  initializeFluxSpaces(db);
  const { threadId, botId, keyFp, space, tag } = input;
  return atomically(db, "flux_mem_accepted", () => {
    db.prepare("INSERT OR IGNORE INTO flux_mem_used(thread_id, key_fp, space, bot_id, thread_tag, first_at) VALUES(?,?,?,?,?,?)").run(threadId, keyFp, space, botId, tag, now);
    db.prepare("INSERT OR IGNORE INTO flux_mem_proven(space, key_fp, at) VALUES(?,?,?)").run(space, keyFp, now);
    if (typeof input.sourceId === "string" && SOURCE_ID.test(input.sourceId)) {
      db.prepare("INSERT OR IGNORE INTO flux_mem_receipt(space, key_fp, thread_id, source_id, at, message_id, turn_id) VALUES(?,?,?,?,?,?,?)").run(space, keyFp, threadId, input.sourceId, now, input.messageId ?? "", input.turnId ?? "");
      input.settleAttempt?.("accepted");
    }
    // a capture of a message the owner already forgot (its turn was still running then): its forget is owed again, now
    const messageId = input.messageId ?? "", turnId = input.turnId ?? "";
    const forgotten = Number(db.prepare("UPDATE flux_mem_forget_msg SET state='owed', next_at=? WHERE thread_id=? AND ((?<>'' AND message_id=?) OR (?<>'' AND turn_id=?))")
      .run(now, threadId, messageId, messageId, turnId, turnId).changes) > 0;
    db.prepare("DELETE FROM flux_mem_limit WHERE space=? AND key_fp=?").run(space, keyFp);
    // a key_bound tombstone says only that this key may not write there; the space itself is not deleted at Flux
    const botGone = Boolean(db.prepare("SELECT 1 AS x FROM flux_mem_tombstone WHERE kind='space' AND subject=? AND (key_fp=? OR key_fp='') AND COALESCE(code,'')<>? LIMIT 1").get(space, keyFp, FLUX_KEY_BOUND_CODE))
      || (tableExists(db, "owner_deleted_threads") && Boolean(db.prepare("SELECT 1 AS x FROM owner_deleted_threads WHERE thread_id=?").get(`bot:${botId}`)));
    if (botGone) { db.prepare(REOWE).run(space, keyFp, "bot", "", "", botId, now, now); return true; }
    if (!fluxThreadOpen(db, threadId)) { db.prepare(REOWE).run(space, keyFp, "thread", threadId, tag, botId, now, now); return true; }
    return forgotten;
  });
}

/** Whether Flux's spaces route is proven for this space and key: a capture there was answered 2xx before (a proof row, or a
 * receipt). Once it is, any 404 to a capture there means the space is gone (Grok M, 106 r1), never an older proxy. */
export function fluxRouteProven(db: DatabaseSync, space: string, keyFp: string): boolean {
  initializeFluxSpaces(db);
  return Boolean(db.prepare("SELECT 1 AS x FROM flux_mem_proven WHERE space=? AND key_fp=?").get(space, keyFp))
    || Boolean(db.prepare("SELECT 1 AS x FROM flux_mem_receipt WHERE space=? AND key_fp=? LIMIT 1").get(space, keyFp));
}

/** Nothing is read while the bot's whole space is owed a DELETE, with any key. A chat or message still owed a delete keeps only its own
 * pairs out (flux-memory-capture.ts recallPermission): the rest of the bot's memory stays readable, whichever key that delete waits for. */
export function fluxReadSpace(db: DatabaseSync, botId: string, keyFp: string): string | null {
  const space = fluxBotSpace(db, botId);
  if (!fluxRouteProven(db, space, keyFp) || tombstoned(db, "space", space, keyFp)) return null;
  if (db.prepare("SELECT 1 FROM flux_mem_owed WHERE space=? AND kind='bot' LIMIT 1").get(space)) return null;
  return space;
}

/** Bots whose Flux space was deleted at Flux for this key (a capture answered 404): Flux memory stays off for them. */
export function fluxSpacesGone(db: DatabaseSync, keyFp: string | null): number {
  initializeFluxSpaces(db);
  if (!keyFp) return 0;
  const row = db.prepare("SELECT COUNT(DISTINCT subject) AS n FROM flux_mem_tombstone WHERE kind='space' AND key_fp=? AND code=?").get(keyFp, FLUX_SPACE_GONE_CODE) as { n?: number } | undefined;
  return Number(row?.n) || 0;
}

/** Bots whose space a capture 409 key_bound_to_other_principal switched off for this key (the owner changed the Flux key). */
export function fluxSpacesBound(db: DatabaseSync, keyFp: string | null): number {
  initializeFluxSpaces(db);
  if (!keyFp) return 0;
  const row = db.prepare("SELECT COUNT(DISTINCT subject) AS n FROM flux_mem_tombstone WHERE kind='space' AND key_fp=? AND code=?").get(keyFp, FLUX_KEY_BOUND_CODE) as { n?: number } | undefined;
  return Number(row?.n) || 0;
}

/** Conversations Flux answered a capture 409 memory_thread_forgotten for (Settings shows one line while there are any). */
export function fluxThreadsForgotten(db: DatabaseSync): number {
  initializeFluxSpaces(db);
  const row = db.prepare("SELECT COUNT(DISTINCT subject) AS n FROM flux_mem_tombstone WHERE kind='thread' AND code='memory_thread_forgotten'").get() as { n?: number } | undefined;
  return Number(row?.n) || 0;
}

/** 409 code: this space already belongs to another Flux principal (the owner changed the Flux key). */
export const FLUX_KEY_BOUND_CODE = "key_bound_to_other_principal";

/** The code a space tombstone written from a capture 404 carries. */
export const FLUX_SPACE_GONE_CODE = "memory_not_found";

/** Flux answered 409 memory_thread_forgotten to a capture: the thread is never captured again (attempt NULL: never withdrawn). */
export function tombstoneFluxThread(db: DatabaseSync, threadId: string, code: string | null, now: number = Date.now()): void {
  initializeFluxSpaces(db);
  db.prepare("INSERT OR IGNORE INTO flux_mem_tombstone(kind, subject, key_fp, code, at, attempt) VALUES('thread', ?, '', ?, ?, NULL)").run(threadId, code, now);
}

/** Flux answered 404 memory_not_found to a capture: the space was shredded (or this key has no personal memory). Never captured
 * again with this key; a late retry must not recreate it. */
export function tombstoneFluxSpace(db: DatabaseSync, space: string, keyFp: string, code: string | null, now: number = Date.now()): void {
  initializeFluxSpaces(db);
  db.prepare("INSERT OR IGNORE INTO flux_mem_tombstone(kind, subject, key_fp, code, at, attempt) VALUES('space', ?, ?, ?, ?, NULL)").run(space, keyFp, code, now);
}

/** Flux answered 429 memory_end_user_limit: that bot's space sends nothing, looked at again after 24 h with one real turn. */
export function setFluxSpaceLimit(db: DatabaseSync, space: string, keyFp: string, now: number = Date.now()): void {
  initializeFluxSpaces(db);
  db.prepare("INSERT OR REPLACE INTO flux_mem_limit(space, key_fp, at) VALUES(?,?,?)").run(space, keyFp, now);
}

/** Bots whose space is at Flux's limit for this key (Settings shows a line while there are any). */
export function fluxLimitedBots(db: DatabaseSync, keyFp: string | null): number {
  initializeFluxSpaces(db);
  if (!keyFp) return 0;
  const row = db.prepare("SELECT COUNT(DISTINCT space) AS n FROM flux_mem_limit WHERE key_fp=?").get(keyFp) as { n?: number } | undefined;
  return Number(row?.n) || 0;
}

const OWE =
  "INSERT OR IGNORE INTO flux_mem_owed(space, key_fp, kind, thread_id, thread_tag, bot_id, state, op_id, attempts, polls, next_at, created_at, attempt) " +
  "VALUES(?, ?, ?, ?, ?, ?, 'owed', NULL, 0, 0, ?, ?, ?)";

/** In the conversation deletion's own transaction: a permanent thread tombstone, and a thread forget owed in every (space, key)
 * the thread was captured to. A row with no stored tag, or a space that is not a bot space, is owed a DELETE of that stored space
 * instead (R4.11.2). Every insert is `INSERT OR IGNORE`: a row an earlier deletion wrote keeps its own attempt token. */
export function oweFluxThreadForget(db: DatabaseSync, threadId: string, attempt: string = randomUUID(), now: number = Date.now()): number {
  initializeFluxSpaces(db);
  db.prepare("INSERT OR IGNORE INTO flux_mem_tombstone(kind, subject, key_fp, code, at, attempt) VALUES('thread', ?, '', 'deleted', ?, ?)").run(threadId, now, attempt);
  const owe = db.prepare(OWE);
  let owed = 0;
  for (const row of db.prepare("SELECT space, key_fp, bot_id, thread_tag FROM flux_mem_used WHERE thread_id=?").all(threadId) as Array<{ space: string; key_fp: string; bot_id: string; thread_tag: string }>) {
    const tagged = Boolean(row.thread_tag) && String(row.space).startsWith("bot:");
    owed += Number(owe.run(row.space, row.key_fp, tagged ? "thread" : "bot", tagged ? threadId : "", tagged ? row.thread_tag : "", row.bot_id ?? "", now + FLUX_FORGET_GRACE_MS, now, attempt).changes);
  }
  return owed;
}

/** In the bot deletion's own transaction: each stored (space, key) the bot captured to is tombstoned and owed a DELETE, never a
 * recomputed name; the recomputed bot space is tombstoned for every key too, so a bot with no row yet never captures. */
export function oweFluxBotDeletion(db: DatabaseSync, botId: string, attempt: string = randomUUID(), now: number = Date.now()): number {
  initializeFluxSpaces(db);
  const tomb = db.prepare("INSERT OR IGNORE INTO flux_mem_tombstone(kind, subject, key_fp, code, at, attempt) VALUES('space', ?, ?, 'deleted', ?, ?)");
  tomb.run(fluxBotSpace(db, botId), "", now, attempt);
  const owe = db.prepare(OWE);
  let owed = 0;
  for (const row of db.prepare("SELECT DISTINCT space, key_fp FROM flux_mem_used WHERE bot_id=?").all(botId) as Array<{ space: string; key_fp: string }>) {
    tomb.run(row.space, row.key_fp, now, attempt);
    owed += Number(owe.run(row.space, row.key_fp, "bot", "", "", botId, now + FLUX_FORGET_GRACE_MS, now, attempt).changes);
  }
  return owed;
}

/** In the Forget's own transaction (forgotten-messages-hook.ts): every forgotten message gets a row. In a thread captured to Flux it is owed a
 * forget by id of every capture that names it (the owner message a turn answered) or its turn (a bot line); a capture written before
 * receipts carried those ids is never placed by time: the hook owes its thread forgotten whole (oweFluxThreadForget).
 * Elsewhere the row is a sent marker: a capture of that message landing later (the thread's first included) re-owes it. */
export function oweFluxMessageForget(db: DatabaseSync, threadId: string, messageId: string, turnId: string, now: number = Date.now()): boolean {
  initializeFluxSpaces(db);
  if (!messageId) return false;
  const used = !!db.prepare("SELECT 1 FROM flux_mem_used WHERE thread_id=? LIMIT 1").get(threadId);
  db.prepare("INSERT INTO flux_mem_forget_msg(thread_id, message_id, turn_id, after_at, before_at, state, attempts, next_at, created_at) VALUES(?,?,?,NULL,NULL,?,0,?,?) " +
    "ON CONFLICT(thread_id, message_id) DO UPDATE SET state=CASE WHEN excluded.state='owed' THEN 'owed' ELSE state END, next_at=excluded.next_at, created_at=excluded.created_at")
    .run(threadId, messageId, turnId, used ? "owed" : "sent", now + FLUX_FORGET_GRACE_MS, now);
  return used;
}

export interface FluxMessageForgetRow { threadId: string; messageId: string; turnId: string; afterAt: number | null; beforeAt: number | null; attempts: number; nextAt: number; lastStatus: number | null }

export function dueFluxMessageForgets(db: DatabaseSync, now: number, limit = 20): FluxMessageForgetRow[] {
  initializeFluxSpaces(db);
  return (db.prepare("SELECT * FROM flux_mem_forget_msg WHERE state='owed' AND next_at<=? ORDER BY next_at, created_at LIMIT ?").all(now, limit) as Array<Record<string, unknown>>)
    .map(messageRowOf);
}
const messageRowOf = (row: Record<string, unknown>): FluxMessageForgetRow => ({ threadId: String(row.thread_id), messageId: String(row.message_id), turnId: String(row.turn_id ?? ""), afterAt: num(row.after_at), beforeAt: num(row.before_at), attempts: Number(row.attempts) || 0, nextAt: Number(row.next_at) || 0, lastStatus: num(row.last_status) });

/** Only a still unanswered send needs the thread selector: past its deadline the thread is owed under that send's own key. Recheck it when the
 * worker is ready, under the receipt writer's lock. `next`: the first deadline still ahead; `owed`: the keys newly owed their thread. */
export function resolveFluxMessageAttempts(db: DatabaseSync, row: FluxMessageForgetRow, now: number): { next: number | null; owed: string[] } {
  return atomically(db, "flux_message_attempts", () => {
    let next: number | null = null;
    const owed: string[] = [];
    for (const d of db.prepare("SELECT space,key_fp,thread_tag,bot_id FROM flux_mem_used WHERE thread_id=?").all(row.threadId)) {
      const deadline = attemptDeadline(db, String(d.space), String(d.key_fp), String(d.thread_tag), row.messageId, row.turnId);
      if (deadline === null) continue;
      if (deadline > now) { next = Math.min(next ?? deadline, deadline); continue; }
      tombstoneFluxThread(db, row.threadId, "deleted", now);
      if (db.prepare(OWE).run(d.space, d.key_fp, "thread", row.threadId, d.thread_tag, d.bot_id, now, now, null).changes) owed.push(String(d.key_fp));
    }
    return { next, owed };
  });
}

/** Whether Flux still has to confirm a delete of a Forget made since `since`: a copy of a message it forgot, or the whole chat where a copy
 * written before receipts named their message leaves no other way. No row names its Forget, so one made later counts too: said open too
 * long, never finished too soon. A delete an earlier Forget left open, with whatever key, does not count. */
export function fluxForgetOpen(db: DatabaseSync, since: number): boolean {
  initializeFluxSpaces(db);
  const made = new Set(db.prepare("SELECT thread_id, message_id FROM flux_mem_forget_msg WHERE created_at>=?").all(since).map(m => m.thread_id + "\0" + m.message_id));
  if (made.size === 0) return false;
  return openMessageCopies(db).some(copy => made.has(copy.threadId + "\0" + copy.messageId))
    || !!db.prepare("SELECT 1 FROM flux_mem_forget_msg m JOIN flux_mem_owed o ON o.kind='thread' AND o.thread_id=m.thread_id JOIN flux_mem_receipt r ON r.space=o.space AND r.key_fp=o.key_fp AND r.thread_id=o.thread_id " +
      "WHERE m.created_at>=? AND r.message_id='' AND r.turn_id='' LIMIT 1").get(since);
}

/** Where a copy of each forgotten message still owed may be at Flux, by key: a receipt, or a send Flux never answered. */
function openMessageCopies(db: DatabaseSync, only?: Pick<FluxMessageForgetRow, "threadId" | "messageId">): Array<{ threadId: string; messageId: string; space: string; keyFp: string }> {
  initializeFluxSpaces(db);
  const where = "m.state='owed'" + (only ? " AND m.thread_id=? AND m.message_id=?" : ""), args = only ? [only.threadId, only.messageId] : [];
  const row = "SELECT m.thread_id, m.message_id, r.space, r.key_fp FROM flux_mem_forget_msg m JOIN flux_mem_receipt r ON r.thread_id=m.thread_id AND ";
  const open = db.prepare(`${row}r.message_id=m.message_id WHERE ${where} UNION ${row}r.turn_id=m.turn_id AND m.turn_id<>'' WHERE ${where}`).all(...args, ...args);
  if (tableExists(db, "transcript_index_state")) {
    const sends = db.prepare("SELECT name FROM transcript_index_state WHERE name>='flux_attempt:' AND name<'flux_attempt;'").all();
    const messages = db.prepare(`SELECT DISTINCT m.thread_id, m.message_id FROM flux_mem_used u JOIN flux_mem_forget_msg m ON m.thread_id=u.thread_id
      WHERE u.space=? AND u.key_fp=? AND u.thread_tag=? AND (m.message_id=? OR (m.turn_id<>'' AND m.turn_id=?)) AND ${where}`);
    for (const { name } of sends) {
      const [, space, keyFp, tag, ids] = /^flux_attempt:([^/]+)\/([^/]+)\/([^/]*)\/(.*)$/s.exec(String(name)) ?? [];
      if (!space || !keyFp || !ids) continue;
      const [message, turn] = JSON.parse(ids);
      for (const m of messages.all(space, keyFp, tag, message, turn, ...args)) open.push({ ...m, space, key_fp: keyFp });
    }
  }
  return open.map(o => ({ threadId: String(o.thread_id), messageId: String(o.message_id), space: String(o.space), keyFp: String(o.key_fp) }));
}

/** The keys one owed message still has a copy under. */
export function fluxMessageOpenKeys(db: DatabaseSync, row: Pick<FluxMessageForgetRow, "threadId" | "messageId">): string[] {
  return openMessageCopies(db, row).map(copy => copy.keyFp);
}

/** Every capture of a forgotten message that names it: the receipts of its thread carrying the message, or its turn. A receipt with neither id
 * (written before this build) is never placed by a time window: the thread is forgotten whole instead (forgotten-messages-hook.ts;
 * MAIN-RULING 2026-11-28T16:44Z on :9879). */
export function fluxMessageReceipts(db: DatabaseSync, row: Pick<FluxMessageForgetRow, "threadId" | "messageId" | "turnId">): Array<{ space: string; keyFp: string; sourceId: string }> {
  initializeFluxSpaces(db);
  return (db.prepare("SELECT space, key_fp, source_id FROM flux_mem_receipt WHERE thread_id=? AND message_id=? AND message_id<>'' UNION SELECT space, key_fp, source_id FROM flux_mem_receipt WHERE thread_id=? AND turn_id=? AND turn_id<>'' ORDER BY 1, 2, 3")
    .all(row.threadId, row.messageId, row.threadId, row.turnId) as Array<{ space: string; key_fp: string; source_id: string }>)
    .map((r) => ({ space: String(r.space), keyFp: String(r.key_fp), sourceId: String(r.source_id) }));
}

export function updateFluxMessageForget(db: DatabaseSync, row: Pick<FluxMessageForgetRow, "threadId" | "messageId">, patch: { attempts: number; nextAt: number; lastStatus: number | null }): void {
  db.prepare("UPDATE flux_mem_forget_msg SET attempts=?, next_at=?, last_status=? WHERE thread_id=? AND message_id=? AND state='owed'").run(patch.attempts, patch.nextAt, patch.lastStatus, row.threadId, row.messageId);
}

/** Every capture known now is forgotten: the row stays, sent, as the marker a late capture re-owes. */
export function finishFluxMessageForget(db: DatabaseSync, row: Pick<FluxMessageForgetRow, "threadId" | "messageId">, status: number | null): void {
  db.prepare("UPDATE flux_mem_forget_msg SET state='sent', attempts=0, last_status=? WHERE thread_id=? AND message_id=?").run(status, row.threadId, row.messageId);
}

/** A deletion that did not commit (the bot's registry save failed): only the rows THIS attempt wrote, and only owed rows never sent. */
export function withdrawFluxForget(db: DatabaseSync, attempt: string): void {
  initializeFluxSpaces(db);
  db.prepare("DELETE FROM flux_mem_tombstone WHERE attempt=?").run(attempt);
  db.prepare("DELETE FROM flux_mem_owed WHERE attempt=? AND state='owed' AND op_id IS NULL").run(attempt);
}

export interface FluxForgetRow {
  space: string; keyFp: string; kind: "thread" | "bot"; threadId: string; threadTag: string; botId: string;
  state: "owed" | "polling"; opId: string | null; attempts: number; polls: number; nextAt: number; createdAt: number;
  lastStatus: number | null; fallbackAt: number | null;
}

export function dueFluxForgets(db: DatabaseSync, now: number, limit = 20): FluxForgetRow[] {
  initializeFluxSpaces(db);
  return (db.prepare("SELECT * FROM flux_mem_owed WHERE next_at<=? ORDER BY next_at, created_at LIMIT ?").all(now, limit) as Array<Record<string, unknown>>).map(rowOf);
}

/** The forgotten messages with a copy still open under this key, the longest due first. */
export function fluxMessageForgetsOfKey(db: DatabaseSync, keyFp: string, limit = 1000): FluxMessageForgetRow[] {
  const mine = new Set(openMessageCopies(db).filter(copy => copy.keyFp === keyFp).map(copy => copy.threadId + "\0" + copy.messageId));
  return (db.prepare("SELECT * FROM flux_mem_forget_msg WHERE state='owed' ORDER BY next_at, created_at").all() as Array<Record<string, unknown>>)
    .map(messageRowOf).filter(row => mine.has(row.threadId + "\0" + row.messageId)).slice(0, limit);
}

/** The row as it is now (null once it is finished). */
export function currentFluxForget(db: DatabaseSync, row: RowKey): FluxForgetRow | null {
  const current = db.prepare(`SELECT * FROM flux_mem_owed WHERE ${PK}`).get(...pk(row)) as Record<string, unknown> | undefined;
  return current ? rowOf(current) : null;
}

export function allFluxForgets(db: DatabaseSync): FluxForgetRow[] {
  initializeFluxSpaces(db);
  return (db.prepare("SELECT * FROM flux_mem_owed ORDER BY next_at, kind, thread_id").all() as Array<Record<string, unknown>>).map(rowOf);
}

/** The soonest a forget row is due (null with none). */
export function nextFluxForgetAt(db: DatabaseSync): number | null {
  initializeFluxSpaces(db);
  const row = db.prepare("SELECT MIN(at) AS at FROM (SELECT MIN(next_at) AS at FROM flux_mem_owed UNION ALL SELECT MIN(next_at) FROM flux_mem_forget_msg WHERE state='owed')").get() as { at?: number | null } | undefined;
  return row?.at === null || row?.at === undefined ? null : Number(row.at);
}

const num = (value: unknown): number | null => value === null || value === undefined ? null : Number(value);
const rowOf = (row: Record<string, unknown>): FluxForgetRow => ({
  space: String(row.space), keyFp: String(row.key_fp), kind: row.kind === "bot" ? "bot" : "thread", threadId: String(row.thread_id ?? ""),
  threadTag: String(row.thread_tag ?? ""), botId: String(row.bot_id ?? ""), state: row.state === "polling" ? "polling" : "owed",
  opId: typeof row.op_id === "string" ? row.op_id : null, attempts: Number(row.attempts) || 0, polls: Number(row.polls) || 0,
  nextAt: Number(row.next_at) || 0, createdAt: Number(row.created_at) || 0, lastStatus: num(row.last_status), fallbackAt: num(row.fallback_at),
});

type RowKey = Pick<FluxForgetRow, "space" | "keyFp" | "kind" | "threadTag">;
const PK = "space=? AND key_fp=? AND kind=? AND thread_tag=?";
const pk = (row: RowKey) => [row.space, row.keyFp, row.kind, row.threadTag] as const;

/** Every update of a row is by its full primary key. */
export function updateFluxForget(db: DatabaseSync, row: RowKey, patch: Partial<Pick<FluxForgetRow, "state" | "opId" | "attempts" | "polls" | "nextAt" | "lastStatus" | "fallbackAt">>): void {
  const current = db.prepare(`SELECT * FROM flux_mem_owed WHERE ${PK}`).get(...pk(row)) as Record<string, unknown> | undefined;
  if (!current) return;
  const next = { ...rowOf(current), ...patch };
  db.prepare(`UPDATE flux_mem_owed SET state=?, op_id=?, attempts=?, polls=?, next_at=?, last_status=?, fallback_at=? WHERE ${PK}`)
    .run(next.state, next.opId, next.attempts, next.polls, next.nextAt, next.lastStatus, next.fallbackAt, ...pk(row));
}

/** Receipts of a thread row (the ids fallback), up to `limit`. */
export function fluxThreadReceipts(db: DatabaseSync, row: Pick<FluxForgetRow, "space" | "keyFp" | "threadId">, limit = 100): string[] {
  initializeFluxSpaces(db);
  return (db.prepare("SELECT source_id FROM flux_mem_receipt WHERE space=? AND key_fp=? AND thread_id=? ORDER BY at, source_id LIMIT ?").all(row.space, row.keyFp, row.threadId, limit) as Array<{ source_id: string }>).map((r) => String(r.source_id));
}

/** Flux forgot these receipted captures (ids fallback): their receipts go. The row is NOT done (R4.7). */
export function dropFluxReceipts(db: DatabaseSync, row: Pick<FluxForgetRow, "space" | "keyFp">, sourceIds: string[]): void {
  atomically(db, "flux_mem_receipts", () => {
    // the receipt also proved this key wrote there (fluxRouteProven): that stays known
    db.prepare("INSERT OR IGNORE INTO flux_mem_proven(space, key_fp, at) VALUES(?,?,0)").run(row.space, row.keyFp);
    const drop = db.prepare("DELETE FROM flux_mem_receipt WHERE space=? AND key_fp=? AND source_id=?");
    for (const id of sourceIds) drop.run(row.space, row.keyFp, id);
  });
}

/** The forget is finished. A thread row: its owed row, used row and receipts. A bot row: every row of (space, key), the shred
 * covered them. Tombstones stay. One transaction. */
export function finishFluxForget(db: DatabaseSync, row: Pick<FluxForgetRow, "space" | "keyFp" | "kind" | "threadTag" | "threadId">): void {
  atomically(db, "flux_forget_done", () => {
    if (tableExists(db, "transcript_index_state")) {
      const prefix = attemptPrefix(row.space, row.keyFp, row.kind === "thread" ? row.threadTag : undefined);
      db.prepare("DELETE FROM transcript_index_state WHERE name>=? AND name<?").run(prefix + "/", prefix + "0");
    }
    if (row.kind === "bot") {
      for (const table of ["flux_mem_owed", "flux_mem_used", "flux_mem_receipt", "flux_mem_limit", "flux_mem_proven"]) db.prepare(`DELETE FROM ${table} WHERE space=? AND key_fp=?`).run(row.space, row.keyFp);
    } else {
      db.prepare(`DELETE FROM flux_mem_owed WHERE ${PK}`).run(...pk(row));
      db.prepare("DELETE FROM flux_mem_used WHERE thread_id=? AND key_fp=? AND space=?").run(row.threadId, row.keyFp, row.space);
      db.prepare("DELETE FROM flux_mem_receipt WHERE space=? AND key_fp=? AND thread_id=?").run(row.space, row.keyFp, row.threadId);
    }
  });
}

/** The 409 code FluxMain says is final: the owner unenrolled the key and it is never enrolled again. */
export const FLUX_KEY_OFF_FINAL = "key_unenrolled_no_auto_reenroll";
/** 409 memory_account_not_enabled: FluxMain auto-enables the key within 15 min, so it is looked at again after 30 min. */
export const FLUX_KEY_OFF_NOT_READY = "memory_account_not_enabled";
export const FLUX_KEY_OFF_NOT_READY_RECHECK_MS = 30 * 60_000;
/** Any other 409 (consent off) is looked at again once a day, with a real turn, never in a loop. */
export const FLUX_KEY_OFF_RECHECK_MS = 24 * 60 * 60_000;

/** Flux answered 409 for this key: Flux Memory is off for it. A final code (key_unenrolled_no_auto_reenroll) is never overwritten
 * for that fingerprint (Astra M3): a later consent or not-enabled answer must not turn a final "off" into a timed recheck. */
export function setFluxKeyOff(db: DatabaseSync, keyFp: string, code: string | null, now: number = Date.now()): void {
  initializeFluxSpaces(db);
  db.prepare(
    "INSERT INTO flux_key_off(key_fp, code, at) VALUES(?,?,?) " +
    "ON CONFLICT(key_fp) DO UPDATE SET code=excluded.code, at=excluded.at WHERE flux_key_off.code IS NOT ?",
  ).run(keyFp, code ? code.slice(0, 64) : null, now, FLUX_KEY_OFF_FINAL);
}

/** A positive account recheck supersedes only earlier account refusals, never a permanent key refusal. */
export function clearFluxAccountRefusal(db: DatabaseSync, keyFp: string, before: number): void {
  initializeFluxSpaces(db);
  db.prepare("DELETE FROM flux_key_off WHERE key_fp=? AND at<? AND code IN (?,?)")
    .run(keyFp, before, FLUX_KEY_OFF_NOT_READY, "memory_consent_disabled");
}

export type FluxKeyOffReason = "final" | "consent" | "not_enabled";

/** Why Flux Memory is off for this key now, or null when it is on (or due its recheck). */
export function fluxKeyOffReason(db: DatabaseSync, keyFp: string, now: number = Date.now()): FluxKeyOffReason | null {
  initializeFluxSpaces(db);
  const row = db.prepare("SELECT code, at FROM flux_key_off WHERE key_fp=?").get(keyFp) as { code?: string | null; at?: number } | undefined;
  if (!row) return null;
  if (row.code === FLUX_KEY_OFF_FINAL) return "final";
  if (row.code === FLUX_KEY_OFF_NOT_READY) return now - Number(row.at) < FLUX_KEY_OFF_NOT_READY_RECHECK_MS ? "not_enabled" : null;
  return now - Number(row.at) < FLUX_KEY_OFF_RECHECK_MS ? "consent" : null;
}

/** The Flux code stored with the 409 that switched this key off (shown to the owner only through fluxCaptureRefusalLine). */
export function fluxKeyOffCode(db: DatabaseSync, keyFp: string): string | null {
  initializeFluxSpaces(db);
  const row = db.prepare("SELECT code FROM flux_key_off WHERE key_fp=?").get(keyFp) as { code?: string | null } | undefined;
  return row?.code ?? null;
}

export function fluxKeyOff(db: DatabaseSync, keyFp: string, now: number = Date.now()): boolean {
  return fluxKeyOffReason(db, keyFp, now) !== null;
}

/** What the owner deleted or forgot that Flux has not confirmed (an accepted delete can still fail): conversations, bots (a deleted bot's own
 * conversations go with its space) and single forgotten messages (one in a conversation owed a delete goes with that). `current`: open under this
 * key, Murage keeps asking; `other`: open under another key, only that key can ask. One delete can be open under both. */
export function fluxDeletesOpen(db: DatabaseSync, currentFp: string | null): { current: number; other: number } {
  initializeFluxSpaces(db);
  const owed = db.prepare("SELECT space, key_fp, kind, thread_id FROM flux_mem_owed").all().map(r => ({ space: String(r.space), keyFp: String(r.key_fp), bot: r.kind === "bot", threadId: String(r.thread_id) }));
  const spaces = new Set(owed.filter(r => r.bot).map(r => r.space + " " + r.keyFp)), threads = new Set(owed.filter(r => !r.bot).map(r => `${r.space} ${r.keyFp} ${r.threadId}`));
  const open = [
    ...owed.filter(r => r.bot || !spaces.has(r.space + " " + r.keyFp)).map(r => ({ keyFp: r.keyFp, id: r.bot ? "b:" + r.space : "t:" + r.threadId })),
    ...openMessageCopies(db).filter(r => !spaces.has(r.space + " " + r.keyFp) && !threads.has(`${r.space} ${r.keyFp} ${r.threadId}`)).map(r => ({ keyFp: r.keyFp, id: `m:${r.threadId}\0${r.messageId}` })),
  ];
  const count = (mine: boolean) => new Set(open.filter(r => (r.keyFp === currentFp) === mine).map(r => r.id)).size;
  return { current: count(true), other: count(false) };
}

/** The deletes only a key other than `key` can ask for. {} with none, or when it cannot be read. */
export function fluxDeletesWaiting(db: () => DatabaseSync, key: string | null): { deletesWaiting?: number } {
  try {
    const { other } = fluxDeletesOpen(db(), key ? fluxKeyFingerprint(key) : null);
    return other > 0 ? { deletesWaiting: other } : {};
  } catch { return {}; }
}
