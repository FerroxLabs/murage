// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DESIGN-SENDID-1025 W5 + MAIN-RULING :14013, on a booted server: an owner send with a sendId and one without (the option-card answer's body)
// that meet one write lock are both stored, in the order they were sent. Its own file, so its server has nothing else writing: the server orders
// sends by arrival, and an earlier test's turn still writing under this lock blocks the server's one thread in 1 s waits, so both requests wait at
// the socket and are read in either order (seen in a probe of the shared file: "b" read 1 s before "a").
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { desktopApi, fixturePreloads, home, stderr } from "./testing/index-harness.ts";

// Only observe admission after the busy writer has joined the line. Neither request can commit under the lock.
fixturePreloads.push("data:text/javascript," + encodeURIComponent(`
  import { registerHooks } from "node:module";
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith("/db-busy.ts")) return loaded;
    const source = loaded.source.toString().replace("ownerLine = tail;",
      'ownerLine = tail; if (run.name === "sendOnce") console.error("W5 admitted");');
    return { ...loaded, source };
  } });
`));

const dbPath = () => join(home, ".murage", "messages.db");
/** Another writer holds the write lock for holdMs. */
function holdLock(holdMs: number) {
  const holder = new DatabaseSync(dbPath());
  holder.exec("PRAGMA busy_timeout=5000");
  holder.exec("BEGIN IMMEDIATE");
  const released = new Promise<void>(resolve => setTimeout(() => { holder.exec("COMMIT"); holder.close(); resolve(); }, holdMs));
  return { released };
}

// W5: on the base "b" (no sendId) is bounced 503. The line keeps the order sends reach the route: the first try is inside it too (db-busy.ts, MAIN-RULING
// :14013), so no send that reaches the route later lands first. The server cannot order two requests its blocked thread reads together (see above).
it("W5 a send with a sendId and one without, under one lock, are both stored in the order they were sent", async () => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot;
  // the new bot's own first writes finish before the lock: the server's thread answers three health checks in a row at once
  for (let quick = 0; quick < 3;) { const t0 = performance.now(); await desktopApi("GET", "/api/health"); quick = performance.now() - t0 < 50 ? quick + 1 : 0; }
  const lock = holdLock(4_500);
  let statuses: number[];
  try {
    const a = desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "a", sendId: "sendid-order-send-01" });
    await expect.poll(() => stderr.includes("W5 admitted"), { timeout: 4_500 }).toBe(true);
    const b = desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "b" });
    await expect.poll(() => stderr.match(/W5 admitted/g)?.length, { timeout: 4_500 }).toBe(2);
    statuses = (await Promise.all([a, b])).map(sent => sent.status);
  } finally { await lock.released; }
  const reader = new DatabaseSync(dbPath(), { readOnly: true });
  let words: string[];
  try {
    // a landed send's words are its line's; a still-queued one's are its own row's
    words = reader.prepare("SELECT COALESCE(m.text, s.text) AS words FROM owner_sends s LEFT JOIN messages m ON m.thread_id=s.thread_id AND m.id=s.message_id WHERE s.thread_id=? ORDER BY s.seq")
      .all(bot.threadId).map(row => String(row.words));
  } finally { reader.close(); }
  expect({ statuses, words }).toEqual({ statuses: [202, 202], words: ["a", "b"] });
}, 30_000);
