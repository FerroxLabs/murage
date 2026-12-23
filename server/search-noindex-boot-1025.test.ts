// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 has no search index (search-removal.ts, design q1025-likeupstream W1 and W19), on a booted server:
// W1: an owner message through the real messages route leaves no search state behind: no search.db file, no search_intents queue.
// W19: a line another process commits straight into messages.db is found by the owner's /api/search in the first request (no index to
//      catch up, nothing to go stale).
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { desktopApi, home, stderr } from "./testing/index-harness.ts";

const dir = () => join(home, ".murage");
const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("W1: an owner message leaves no search.db and no search_intents queue", async () => {
  const bot = (await desktopApi("POST", "/api/bots", { name: "No index" })).body.bot;
  try {
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "the marshwort owner line" })).status).toBe(202);
    const db = new DatabaseSync(join(dir(), "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      const saved = () => !!db.prepare("SELECT 1 FROM messages WHERE thread_id=? AND text LIKE '%marshwort%' LIMIT 1").get(bot.threadId);
      for (let waited = 0; waited < 30_000 && !saved(); waited += 100) await settle(100);
      expect(saved(), stderr.slice(-2000)).toBe(true);
      // long enough for any index writer of an earlier build to have run its first batch
      await settle(5_000);
      const queue = db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name='search_intents'").get() as { n: number };
      expect({ file: existsSync(join(dir(), "search.db")), queue: Number(queue.n) }).toEqual({ file: false, queue: 0 });
    } finally { db.close(); }
  } finally { await desktopApi("DELETE", `/api/bots/${bot.id}`); }
}, 120_000);

it("W19: a line another process commits is found by owner search in the first request", async () => {
  const bot = (await desktopApi("POST", "/api/bots", { name: "Foreign line" })).body.bot;
  const db = new DatabaseSync(join(dir(), "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,'user','text',?,?)")
      .run(bot.threadId, "foreign", Date.now(), "the sedgewren foreign line", JSON.stringify({ id: "foreign", at: Date.now(), role: "user", kind: "text", text: "the sedgewren foreign line", origin: "desktop" }));
    const answer: { status: number; body: any } = await desktopApi("GET", "/api/search?q=sedgewren&limit=40");
    expect(answer.status).toBe(200);
    expect(answer.body.hits.map((hit: { messageId: string }) => hit.messageId)).toContain("foreign");
  } finally { db.close(); await desktopApi("DELETE", `/api/bots/${bot.id}`); }
}, 120_000);
