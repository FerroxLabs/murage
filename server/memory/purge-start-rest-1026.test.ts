// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1026-green3 (ledger 1.0.26 row PURGE-START-REST, MAIN-RULING 2026-12-16T05:36:38Z) and lane D (wal-maintenance.ts, the checkpointer).
// The start's other erasures after the view purge (q1026-purgebytes, recall-purge-bytes-1026.test.ts): the line keys an older build stored
// (applyStoredLineKeysAtStart) and an earlier build's search queue (dropSearchState). Their words leave messages.db and its log when the
// start that erases them returns, not at the checkpointer's first idle pass about 6 s later.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { commitMemoryImport, previewMemoryImport } from "./import.ts";
import type { MemoryRoster } from "./policy.ts";

const until = async (done: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  return done();
};
const file = () => join(DATA_DIR, "messages.db");
const holds = (word: string) => [file(), `${file()}-wal`].filter(path => existsSync(path) && readFileSync(path).includes(word));
beforeEach(() => {
  closeDatabase();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
});
afterEach(() => closeDatabase());

type Row = { name: string; seed: (word: string) => void; erased: () => number };
const ROWS: Row[] = [
  {
    // a heading an older build keyed (an 'import' line:sha256 tombstone, as 1.0.25 wrote it) still sits in N notebook copies
    name: "stored line key",
    seed: word => {
      const line = `Gate code 8261 ${word}`, bots = Array.from({ length: 3 }, (_, i) => ({ id: `fxpurgerest${i}` }));
      for (const [i, bot] of bots.entries()) {
        mkdirSync(join(DATA_DIR, "workspaces", bot.id, "memory"), { recursive: true });
        writeFileSync(join(DATA_DIR, "workspaces", bot.id, "MEMORY.md"), `- kept line ${i}.\n## ${line}\n- other kept line ${i}.\n`);
      }
      // the importer reads a roster only to admit a selection's bot id (testing/legacy-import-seed.ts, LegacyImportRoster)
      const ticket = ownerMemoryTicket(), roster = { bots, groups: [] } as unknown as MemoryRoster;
      commitMemoryImport(ticket, previewMemoryImport(ticket, bots.map(bot => ({ kind: "bot" as const, botId: bot.id })), roster).previewId, roster, false);
      const db = database();
      const scope = String((db.prepare("SELECT scope_id AS s FROM memory_records WHERE id>='legacy:' AND id<'legacy;' LIMIT 1").get() as { s: string }).s);
      db.prepare("INSERT INTO memory_tombstones VALUES(?,'import',?,NULL,?,(SELECT deletion_epoch FROM memory_meta WHERE id=1),'owner-forget',?)")
        .run(randomUUID(), scope, `line:${createHash("sha256").update(line).digest("hex")}`, Date.now());
    },
    erased: () => Number((database().prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id>='legacy:' AND source_id<'legacy;' AND instr(payload,'Gate code 8261')>0").get() as { n: number }).n),
  },
  {
    // an earlier build's search queue (search-removal.ts): its rows name the threads the owner searched
    name: "earlier search queue",
    seed: word => {
      const db = database();
      db.exec("CREATE TABLE search_intents(seq INTEGER PRIMARY KEY, nonce INTEGER, rowid INTEGER, thread_key TEXT)");
      const put = db.prepare("INSERT INTO search_intents VALUES (?, 7, ?, ?)");
      for (let i = 0; i < 200; i++) put.run(i, i, `${word.repeat(8)}${i}`);
      db.prepare("INSERT OR REPLACE INTO transcript_index_state(name, done, cursor, skipped) VALUES ('search_owner', 0, 0, 0)").run();
    },
    erased: () => database().prepare("SELECT 1 FROM sqlite_schema WHERE name='search_intents'").get() ? 1 : 0,
  },
];

it.each(ROWS)("PURGE-START-REST $name: the start that erases it leaves none of its words in messages.db or its log when it returns", async row => {
  const word = "fixturerestword";
  database();
  row.seed(word);
  // preconditions, not the witness: the next start has something to erase, and the words are in the file
  expect(row.erased()).toBeGreaterThan(0);
  closeDatabase();
  // the first session's checkpointer is the last connection: its close copies the log into the file and removes it
  expect(await until(() => !existsSync(`${file()}-wal`))).toBe(true);
  expect(holds(word)).toEqual([file()]);

  // the trigger: the next start (the checkpointer's own connection opens later, off this call)
  database();
  // WITNESS: the start's erasure reached the file before it returned
  expect(holds(word), "an erased word is still readable in messages.db or its log after the start returned").toEqual([]);
  expect(row.erased(), "the start did not erase it").toBe(0);
  closeDatabase();
  expect(holds(word)).toEqual([]);
}, 120_000);
