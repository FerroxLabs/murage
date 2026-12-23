// SPDX-License-Identifier: AGPL-3.0-or-later
// H1 (MAIN-RULING n4:12699), through the real /api/search route on a booted server: a word said only before the newest bounded window
// (SHORT_QUERY_WINDOW rows) is reached by following `next`, even when a window holds no hit (1.0.25 has no index, search-removal.ts).
// FABLE n4:12884 (privacy, the MAIN-RULING :12775 class): a caller that is not the owner's desktop is never handed the time of the row a
// window stopped on (a line withheld from it); its `next` is sealed and still continues to the oldest row.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { api, desktopApi, home, stderr } from "./testing/index-harness.ts";

it("an owner search continues past an empty window to the oldest row", async () => {
  const bot = (await desktopApi("POST", "/api/bots", { name: "Old word" })).body.bot;
  const db = new DatabaseSync(join(home, ".murage", "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    // the oldest row says the word; 9,000 newer lines that never say it (more than two windows), one short write
    db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,'user','text',?,?)")
      .run(bot.threadId, "oldest", 1, "the quillwort canary line", JSON.stringify({ id: "oldest", at: 1, role: "user", kind: "text", text: "the quillwort canary line", origin: "desktop" }));
    db.prepare(`WITH RECURSIVE n(v) AS (VALUES(0) UNION ALL SELECT v+1 FROM n WHERE v<8999)
      INSERT INTO messages(thread_id,id,at,role,kind,text,json) SELECT ?,'f-'||v,1000+v,'user','text','filler line '||v,
      json_object('id','f-'||v,'at',1000+v,'role','user','kind','text','text','filler line '||v,'origin','desktop') FROM n`).run(bot.threadId);
    let next: string | null = null, found = false, pages = 0;
    do {
      const answer: { status: number; body: any } = await desktopApi("GET", `/api/search?q=quillwort&limit=40${next ? `&before=${encodeURIComponent(next)}` : ""}`).catch((error) => { throw new Error(`search failed: ${error}\n${stderr.slice(-4000)}`); });
      expect(answer.status).toBe(200);
      found = answer.body.hits.some((hit: { messageId: string }) => hit.messageId === "oldest");
      next = answer.body.next ?? null;
      pages++;
    } while (!found && next && pages < 10);
    expect(found).toBe(true);
  } finally { db.close(); await desktopApi("DELETE", `/api/bots/${bot.id}`); }
}, 120_000);

it("a caller that is not the owner's desktop continues past withheld rows without being given their time", async () => {
  const bot = (await desktopApi("POST", "/api/bots", { name: "Withheld window" })).body.bot;
  const db = new DatabaseSync(join(home, ".murage", "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,'user','text',?,?)")
      .run(bot.threadId, "oldest-door", 1, "the bladderwrack canary line", JSON.stringify({ id: "oldest-door", at: 1, role: "user", kind: "text", text: "the bladderwrack canary line", origin: "desktop" }));
    // 9,000 newer lines withheld from every caller but the owner: whichever one a window stops on, this caller is never shown it
    db.prepare(`WITH RECURSIVE n(v) AS (VALUES(0) UNION ALL SELECT v+1 FROM n WHERE v<8999)
      INSERT INTO messages(thread_id,id,at,role,kind,text,json) SELECT ?,'w-'||v,1000+v,'user','text','withheld line '||v,
      json_object('id','w-'||v,'at',1000+v,'role','user','kind','text','text','withheld line '||v,'origin','desktop','withheldFromBots',json('true')) FROM n`).run(bot.threadId);
    let next: string | null = null, found = false, pages = 0;
    do {
      const answer: { status: number; body: any } = await api("GET", `/api/search?q=bladderwrack&limit=40${next ? `&before=${encodeURIComponent(next)}` : ""}`);
      expect(answer.status, stderr.slice(-2000)).toBe(200);
      found = answer.body.hits.some((hit: { messageId: string }) => hit.messageId === "oldest-door");
      next = answer.body.next ?? null;
      // a window that showed nothing never names the time (or rowid) of the withheld row it stopped on
      if (!found) expect(next, "a window that showed nothing still continues").not.toBeNull();
      if (!found) expect(next).not.toMatch(/^\d+(?:\.\d+)?(?::[\w-]+)?$/);
      pages++;
    } while (!found && next && pages < 10);
    expect(found).toBe(true);
  } finally { db.close(); await desktopApi("DELETE", `/api/bots/${bot.id}`); }
}, 120_000);
