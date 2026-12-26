// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// profile.mjs: makes a real-size history out of made-up lines, and reads back what a data folder holds. Only while the app is closed.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const WORDS = "harbour lantern meadow copper violin saddle orchard pebble compass ribbon thimble walnut anchor bramble candle".split(" ");
const sentence = i => Array.from({ length: 90 }, (_, k) => WORDS[(i * 7 + k * (1 + i % 5)) % WORDS.length]).join(" ");

/** Copies the shape of real rows this app wrote (one owner line, one bot line) into `rows` older lines, spread over `threads`. */
export function grow(file, threads, rows) {
  const db = new DatabaseSync(file);
  try {
    const columns = db.prepare("PRAGMA table_info(messages)").all().map(c => c.name);
    const shape = role => { const row = db.prepare("SELECT * FROM messages WHERE role=? AND kind='text' AND text<>'' ORDER BY at DESC LIMIT 1").get(role); if (!row) throw new Error(`no ${role} line to copy the shape of`); return row; };
    const shapes = [shape("user"), shape("bot")], insert = db.prepare(`INSERT INTO messages(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`), from = Date.now() - 400 * 864e5;
    db.exec("PRAGMA synchronous=OFF");
    for (let n = 0; n < rows;) {
      db.exec("BEGIN");
      for (const end = Math.min(rows, n + 20_000); n < end; n++) {
        const row = { ...shapes[n % 2] }, json = JSON.parse(row.json), thread = threads[Math.floor(n / 2) % threads.length];
        Object.assign(row, { id: `old-${n}`, thread_id: thread, at: from + n * 60, text: `Old line ${n}: ${sentence(n)}` });
        for (const key of ["id", "at", "text"]) if (key in json) json[key] = row[key]; if ("threadId" in json) json.threadId = thread; delete json.turnId; delete json.requestId; row.json = JSON.stringify(json);
        insert.run(...columns.map(c => row[c]));
      }
      db.exec("COMMIT");
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
  return statSync(file).size;
}

/** The old lines in order as one sum, every other line by its id (cards without words too), and the number of memory records. */
export function holds(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const sum = createHash("sha256"); let messages = 0;
    for (const m of db.prepare("SELECT thread_id, id, role, text FROM messages WHERE id LIKE 'old-%' ORDER BY id").iterate()) { sum.update(JSON.stringify([m.thread_id, m.id, m.role, m.text]) + "\n"); messages++; }
    return { old: messages, sum: sum.digest("hex"), recent: db.prepare("SELECT thread_id, id, role, text FROM messages WHERE id NOT LIKE 'old-%' ORDER BY at, id").all().map(m => `${m.thread_id} ${m.id} ${m.role} ${m.text ?? ""}`),
      memory: Number(db.prepare("SELECT count(*) n FROM memory_records").get().n) };
  } finally { db.close(); }
}
