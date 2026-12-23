// q1026-mcscrubrace W-MCS5 (W-D1 memcore-capture-1026-api.test.ts:1034): rewriteFtsSegments on a table that keeps merging (one write
// transaction per step, rows of many sizes, so FTS5's automerge and crisis merge leave merges in progress and free segment ids). Each
// Forget deletes one row that holds a token of its own and runs the rewrite in its transaction (rolled back after the read, so the
// table keeps growing). A rewrite that answers false keeps the Forget owed (the W-D1 break); a true answer with the token's bytes left
// would be a leak. Fixture data only, in memory.
import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { rewriteFtsSegments } from "./index.ts";

const CREATE = {
  win_fts: "CREATE VIRTUAL TABLE win_fts USING fts5(body,content='',contentless_delete=1,tokenize='unicode61')",
  lexical: "CREATE VIRTUAL TABLE lexical USING fts5(id UNINDEXED,version UNINDEXED,text,tokenize='unicode61')",
} as const;

describe("W-MCS5 rewriteFtsSegments on a table with merges in progress", () => {
  for (const table of ["win_fts", "lexical"] as const) it(`${table}: every Forget's rewrite answers rewritten and leaves no byte of the forgotten token (control: 400 Forgets ran)`, () => {
    const db = new DatabaseSync(":memory:");
    db.exec(CREATE[table]);
    db.exec(`INSERT INTO ${table}(${table},rank) VALUES('secure-delete',1)`);
    const insert = table === "lexical"
      ? (rowid: number, text: string) => db.prepare("INSERT INTO lexical(rowid,id,version,text) VALUES(?,?,1,?)").run(rowid, `n${rowid}`, text)
      : (rowid: number, text: string) => db.prepare("INSERT INTO win_fts(rowid,body) VALUES(?,?)").run(rowid, text);
    const holding = (token: string) => Number((db.prepare(`SELECT count(*) AS n FROM ${table}_data WHERE instr(block,?)>0`).get(Buffer.from(token)) as { n: number }).n)
      + Number((db.prepare(`SELECT count(*) AS n FROM ${table}_idx WHERE instr(term,?)>0`).get(Buffer.from(token)) as { n: number }).n);
    let row = 1, forgets = 0, refused = 0, left = 0;
    for (let step = 0; step < 420; step++) {
      db.exec("BEGIN");
      for (let j = 0; j < 1 + (step % 5); j++, row++) insert(row, `${j === 0 ? `zq${step}x ` : ""}${Array.from({ length: 20 + (step % 50) * 10 }, (_, i) => `w${(row * 7 + i * 13) % 500}`).join(" ")}`);
      db.exec("COMMIT");
      if (step < 20) continue;
      const token = `zq${step - 1 - (step % 17)}x`;
      const hit = db.prepare(`SELECT rowid FROM ${table} WHERE ${table} MATCH ?`).get(token) as { rowid: number } | undefined;
      if (!hit) continue;
      db.exec("BEGIN");
      db.prepare(`DELETE FROM ${table} WHERE rowid=?`).run(hit.rowid);
      if (!rewriteFtsSegments(db, table)) refused++;
      if (holding(token) > 0) left++;
      forgets++;
      db.exec("ROLLBACK");
    }
    db.close();
    expect({ forgets, refused, left }).toEqual({ forgets: 400, refused: 0, left: 0 });
  });
});
