// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 search removal (search-removal.ts), MAIN-RULING n4:12699:
// H2: opening a data dir an earlier build wrote drops that build's proof that search.db is in step (the search_owner row and the
//     search_intents queue) in the open itself, before the port listens and before the files go, so a rollback finds nothing to trust.
// H4: an inherited in-file index (messages_fts) still holding a deleted conversation's words is erased because of the delete, in
//     process, without a restart; the owner is told until then.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database, holdSearchIndexUntil } from "./database.ts";
import { closeMessageDb, deleteThread, insertMessage } from "./message-db.ts";
import { MESSAGE_SEARCH_DDL } from "./message-tables.ts";
import { ConversationDeletions, runConversationDeletion } from "./conversation-deletion.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const THREAD = "5f0c3a2e-1111-4222-8333-444455556666";
const CANARY = "qxcanaryvelvetq";
const file = () => join(DATA_DIR, "messages.db");
const never = new Promise<void>(() => {});

beforeEach(() => {
  closeMessageDb(); closeDatabase();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  // the port never opens in these runs: only what the open itself and a delete do is seen
  holdSearchIndexUntil(never);
});
afterEach(() => { closeMessageDb(); closeDatabase(); holdSearchIndexUntil(null); });

/** The data dir as an earlier build left it: its owner row, its intents queue (with the watermark rows its valid() reads) and search.db. */
function earlierBuildState(): void {
  database(); closeMessageDb(); closeDatabase();
  const side = new DatabaseSync(file());
  side.exec(`CREATE TABLE IF NOT EXISTS search_intents(seq INTEGER PRIMARY KEY AUTOINCREMENT, nonce INTEGER NOT NULL, rowid INTEGER, thread_key TEXT,
    CHECK ((rowid IS NULL) <> (thread_key IS NULL)), CHECK (thread_key IS NULL OR length(CAST(thread_key AS BLOB)) <= 72))`);
  side.prepare("INSERT INTO search_intents(nonce,rowid) VALUES(7,1)").run();
  side.prepare("INSERT OR REPLACE INTO transcript_index_state(name,done,cursor,skipped) VALUES('search_owner','owner-a',0,0)").run();
  side.close();
  writeFileSync(join(DATA_DIR, "search.db"), "earlier index");
}

it("H2: the open drops search_owner, search_intents and search.db before the port opens", () => {
  earlierBuildState();
  const db = database();
  // the port has not opened (held), yet nothing an earlier build trusts is left
  const owner = db.prepare("SELECT COUNT(*) AS n FROM transcript_index_state WHERE name IN ('search_owner','search_fts','search_merge')").get() as { n: number };
  const queue = db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='search_intents'").get() as { n: number };
  expect({ owner: Number(owner.n), queue: Number(queue.n), file: existsSync(join(DATA_DIR, "search.db")) }).toEqual({ owner: 0, queue: 0, file: false });
});

it("H4: deleting a conversation erases its words from an inherited messages_fts without a restart, and says so until then", async () => {
  const db = database();
  insertMessage(THREAD, { id: "m1", role: "user", kind: "text", text: `the ${CANARY} words`, at: 1 });
  insertMessage("other-thread", { id: "m2", role: "user", kind: "text", text: "kept words", at: 2 });
  // an earlier build's in-file index, never retired, holding the conversation's words
  db.exec(MESSAGE_SEARCH_DDL);
  db.prepare("INSERT INTO messages_fts(rowid,t) SELECT rowid,text FROM messages").run();
  const deletions = new ConversationDeletions({ dataDir: DATA_DIR, database: () => database() });
  const { report } = await runConversationDeletion(deletions, { threadIds: [THREAD], engineKinds: [], engineHomes: [] }, () => { deleteThread(THREAD); return true; }, async () => {});
  // the notice stays while the index still holds the words
  expect(report.leftovers.some((left) => left.where.startsWith("local search index"))).toBe(true);
  const indexLeft = () => !!database().prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'messages_fts*' LIMIT 1").get();
  for (let waited = 0; waited < 150_000 && indexLeft(); waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
  expect(indexLeft()).toBe(false);
  database().exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const bytes = Buffer.concat([readFileSync(file()), existsSync(file() + "-wal") ? readFileSync(file() + "-wal") : Buffer.alloc(0)]);
  expect(bytes.includes(Buffer.from(CANARY))).toBe(false);
}, 180_000);
