// SPDX-License-Identifier: AGPL-3.0-or-later
// Every query uses a bounded newest window (1.0.25: there is no search index, search-removal.ts).
import { mkdirSync } from "node:fs";
import { beforeEach, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { database } from "./database.ts";
import { closeMessageDb, insertMessage, searchMessagesWithMeta, SHORT_QUERY_WINDOW } from "./message-db.ts";
import { rebuildSearchFixture, watchSearch } from "./testing/message-search-fixture.ts";
import type { Message } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const msg = (id: string, text: string, at: number): Message => ({ id, role: "user", kind: "text", text, at });

beforeEach(() => {
  closeMessageDb();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
});

function fill(total: number) {
  insertMessage("t", msg("oldest", "zq marker in the oldest row", 1));
  const db = database();
  db.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<?)
    INSERT INTO messages(thread_id,id,at,role,kind,text,json)
    SELECT 't','f-'||v,1000+v,'user','text','filler line '||v,'{}' FROM n`).run(total);
  insertMessage("t", msg("newest", "zq marker in the newest row", 10_000_000));
}

for (const total of [1_000, 200_000]) {
  it(`a 2-character search is a bounded window with ${total} filler rows`, async () => {
    fill(total);
    const result = searchMessagesWithMeta("zq");
    // partial only when the window ran out before the rows did: a small install's answer is complete
    expect(result.partial).toBe(total + 2 > SHORT_QUERY_WINDOW);
    // the newest row is found; the oldest, far outside the window, is not scanned for
    expect(result.hits.map((hit) => hit.messageId)).toContain("newest");
    if (total > 4_000) expect(result.hits.map((hit) => hit.messageId)).not.toContain("oldest");
  });

  it(`a 3-character search is the same bounded window with ${total} filler rows`, async () => {
    fill(total);
    const result = searchMessagesWithMeta("marker");
    expect(result.hits.map((hit) => hit.messageId)).toContain("newest");
    expect(result.partial).toBe(total + 2 > SHORT_QUERY_WINDOW);
    if (total > 4_000) expect(result.hits.map((hit) => hit.messageId)).not.toContain("oldest");
  });
}

/** A word said in `total` older rows, then a thousand newer rows without it. */
async function common(total: number) {
  const db = database();
  db.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<?)
    INSERT INTO messages(thread_id,id,at,role,kind,text,json)
    SELECT 't','c-'||v,1000+v,'user','text','about the email number '||v,'{}' FROM n`).run(total);
  // newer rows that never say it, so the walk passes a thousand rows before the first hit
  db.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<?)
    INSERT INTO messages(thread_id,id,at,role,kind,text,json)
    SELECT 't','n-'||v,10000000+v,'user','text','unrelated line '||v,'{}' FROM n`).run(1_000);
  await rebuildSearchFixture(db);
}

for (const total of [2_500, 40_000]) {
  it(`a common word in ${total} rows stops at the first full page of hits and is partial`, async () => {
    await common(total);
    const { out: result, statements } = watchSearch(() => searchMessagesWithMeta("email"));
    // a full page of verified hits ends the walk: more matches exist, so it says partial
    expect(result.partial).toBe(true);
    expect(result.hits).toHaveLength(40);
    expect(result.hits[0]!.messageId).toBe(`c-${total}`);
    expect(statements.some((sql) => /messages_fts|search_intents/.test(sql.sql))).toBe(false);
  });
}

it("a word under the cap: partial while matches lie beyond the page, complete once the page holds them all", async () => {
  await common(300);
  expect(searchMessagesWithMeta("email").hits).toHaveLength(40);
  expect(searchMessagesWithMeta("email").partial).toBe(true);
  expect(searchMessagesWithMeta("email", 300).hits).toHaveLength(300);
  expect(searchMessagesWithMeta("email", 300).partial).toBe(false);
});

/** One "email" row in thread A, then 2,500 newer "email" rows in thread B, then newer filler. */
function crowded(inB: number, inA = 1) {
  const db = database();
  const ins = (thread: string, prefix: string, base: number, n: number, text: string) =>
    db.prepare(`WITH RECURSIVE n(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM n WHERE v<?)
      INSERT INTO messages(thread_id,id,at,role,kind,text,json)
      SELECT ?,?||v,?+v,'user','text',?||v,'{}' FROM n`).run(n, thread, prefix, base, text);
  ins("A", "a-", 1000, inA, "please send the email number ");
  ins("B", "b-", 100_000, inB, "another email number ");
  ins("B", "z-", 10_000_000, 1_000, "unrelated line ");
  ins("A", "y-", 20_000_000, 1_000, "unrelated line ");
}

it("a scoped search walks its own thread: the hit behind 2,500 newer matches elsewhere is found, complete", () => {
  crowded(2_500);
  const result = searchMessagesWithMeta("email", 40, "A");
  expect(result.hits.map((hit) => hit.messageId)).toEqual(["a-1"]);
  expect(result.partial).toBe(false);
  const short = searchMessagesWithMeta("em", 40, "A");
  expect(short.hits.map(hit => hit.messageId)).toEqual(["a-1"]);
  expect(short.partial).toBe(false);
});
