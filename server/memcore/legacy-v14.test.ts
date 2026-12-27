// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-memraw-migrate guard LEGACY-FROZEN: the frozen 1.0.24 "live record" text (memcore/legacy-v14.ts) is the legacy layer's own
// CURRENT_MEMORY AND REACHABLE_RECORD while that layer still exists. When the cutover deletes server/memory this row goes with it; the
// frozen text stays. Owner = lane q1025-memraw-migrate.
import { expect, it } from "vitest";
import { CURRENT_MEMORY, REACHABLE_RECORD } from "../memory/eligibility.ts";
import { LEGACY_V14_LIVE_SQL } from "./legacy-v14.ts";

it("LEGACY-FROZEN the frozen 1.0.24 live-record predicate is the legacy layer's own", () => {
  expect(LEGACY_V14_LIVE_SQL).toBe(`${CURRENT_MEMORY} AND ${REACHABLE_RECORD}`);
});

it("PURGE-SECURE-RESTORE the purge runs with secure_delete ON and gives the connection back its own setting (the shared one runs FAST)", async () => {
  const { DatabaseSync } = await import("../testing/sqlite-metered.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { purgeLegacyV14 } = await import("./legacy-v14.ts");
  const dir = mkdtempSync(join(tmpdir(), "legacy-v14-secure-"));
  try {
    const legacy = new DatabaseSync(join(dir, "messages.db")), core = new DatabaseSync(join(dir, "core.sqlite"));
    legacy.exec("CREATE TABLE memory_meta(id INTEGER PRIMARY KEY); CREATE TABLE memory_records(id TEXT, version INTEGER, text TEXT, PRIMARY KEY(id,version)); INSERT INTO memory_records VALUES('r',1,'The fixture keeps jade spindles.'); PRAGMA secure_delete=FAST");
    const during: number[] = [];
    legacy.function("seen_secure", () => { during.push(Number(legacy.prepare("PRAGMA secure_delete").get()?.secure_delete)); return 1; });
    legacy.exec("CREATE TRIGGER seen AFTER DELETE ON memory_records BEGIN SELECT seen_secure(); END");
    const result = purgeLegacyV14(core, legacy, dir);
    expect({ purged: result.purged, during, after: Number(legacy.prepare("PRAGMA secure_delete").get()?.secure_delete) }).toEqual({ purged: 1, during: [1], after: 2 });
    legacy.close(); core.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The start's purge is not alone on messages.db: its own commit wakes the log's checkpointer (wal-maintenance.ts), and SQLite answers a second
// checkpoint "busy" at once, without waiting. Here another connection really runs one: a worker's FULL checkpoint, held open by a reader.
it("PURGE-WAITS a checkpoint of another connection that ends in a moment does not leave the forgotten words for the next start", async () => {
  const { DatabaseSync } = await import("../testing/sqlite-metered.ts");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Worker } = await import("node:worker_threads");
  const { purgeLegacyV14 } = await import("./legacy-v14.ts");
  const dir = mkdtempSync(join(tmpdir(), "legacy-v14-waits-")), file = join(dir, "messages.db"), words = "The fixture keeps jade spindles.";
  const flags = new Int32Array(new SharedArrayBuffer(12)), READING = 0, FOLD = 1, LET_GO = 2;
  const wait = (index: number) => { if (Atomics.wait(flags, index, 0, 20_000) === "timed-out") throw new Error(`fixture: step ${index} never came`); };
  const signal = (index: number) => { Atomics.store(flags, index, 1); Atomics.notify(flags, index); };
  const sources = [`const db = new DatabaseSync(file); db.exec("BEGIN"); db.prepare("SELECT count(*) FROM memory_records").get();
    Atomics.store(flags, ${READING}, 1); Atomics.notify(flags, ${READING}); Atomics.wait(flags, ${LET_GO}, 0, 20000); Atomics.wait(flags, ${LET_GO}, 1, 150); db.exec("COMMIT"); db.close();`,
  `const db = new DatabaseSync(file); db.exec("PRAGMA busy_timeout=20000"); Atomics.wait(flags, ${FOLD}, 0, 20000);
    while (Number(db.prepare("PRAGMA wal_checkpoint(FULL)").get().busy) !== 0); db.close();`];
  const legacy = new DatabaseSync(file), core = new DatabaseSync(join(dir, "core.sqlite")), index = new DatabaseSync(join(dir, "memory-index.db"));
  let workers: InstanceType<typeof Worker>[] = [];
  try {
    legacy.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE memory_meta(id INTEGER PRIMARY KEY);
      CREATE TABLE memory_records(id TEXT, version INTEGER, text TEXT, PRIMARY KEY(id,version)); INSERT INTO memory_records VALUES('r',1,'${words}')`);
    index.exec(`CREATE TABLE entries(text TEXT); INSERT INTO entries VALUES('${words}')`); index.close();
    workers = sources.map(source => new Worker(`const { workerData: { file, shared } } = require("node:worker_threads"); const { DatabaseSync } = require("node:sqlite"); const flags = new Int32Array(shared); ${source}`,
      { eval: true, workerData: { file, shared: flags.buffer } }));
    const ended = Promise.all(workers.map(worker => new Promise<void>((resolve, reject) => { worker.once("exit", () => resolve()); worker.once("error", reject); })));
    wait(READING);
    legacy.exec("INSERT INTO memory_meta VALUES(7)"); // the reader's view is now older than the log
    const probe = new DatabaseSync(file);
    let held = 0;
    legacy.function("other_checkpoint", () => {
      signal(FOLD);
      for (const until = Date.now() + 20_000; !held && Date.now() < until;) held = Number(probe.prepare("PRAGMA wal_checkpoint(PASSIVE)").get()?.busy);
      signal(LET_GO);
      return 1;
    });
    legacy.exec("CREATE TRIGGER other AFTER DELETE ON memory_records BEGIN SELECT other_checkpoint(); END");
    const result = purgeLegacyV14(core, legacy, dir);
    const left = ["messages.db", "messages.db-wal", "memory-index.db"].filter(name => readFileSync(join(dir, name)).includes(words));
    expect({ held, purged: result.purged > 0, flushed: result.flushed, done: core.prepare("SELECT count(*) AS n FROM legacy_purged").get()?.n, left })
      .toEqual({ held: 1, purged: true, flushed: true, done: 1, left: [] });
    probe.close();
    await ended;
  } finally {
    for (const index of [READING, FOLD, LET_GO]) signal(index);
    await Promise.all(workers.map(worker => worker.terminate()));
    legacy.close(); core.close(); rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// The same purge beside a holder of the write lock, and beside a reader that outlasts its wait: the first is waited for; the second keeps only
// messages.db's log, so the record index, a file of its own, is still emptied and the purge stays owed. The index's holder counts its time from
// the moment that log is empty, which is when the purge turns to the index.
it.each([
  ["PURGE-WAITS-WRITE a write lock of messages.db held for a moment is waited for", { on: "messages.db", sql: "BEGIN IMMEDIATE", holdMs: 200, result: { purged: true, flushed: true, done: 1, index: false } }],
  ["PURGE-WAITS-INDEX a write lock of the record index held for a moment is waited for", { on: "memory-index.db", sql: "BEGIN IMMEDIATE", holdMs: 200, result: { purged: true, flushed: true, done: 1, index: false } }],
  ["PURGE-HELD a reader that stays: still owed, the record index is emptied all the same", { on: "messages.db", sql: "BEGIN; SELECT count(*) FROM memory_records", holdMs: 0, result: { purged: true, flushed: false, done: 0, index: false } }],
] as const)("%s", async (name, { on, sql, holdMs, result: wanted }) => {
  const { DatabaseSync } = await import("../testing/sqlite-metered.ts");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Worker } = await import("node:worker_threads");
  const { purgeLegacyV14 } = await import("./legacy-v14.ts");
  const dir = mkdtempSync(join(tmpdir(), "legacy-v14-held-")), file = join(dir, "messages.db"), words = "The fixture keeps jade spindles.";
  const flags = new Int32Array(new SharedArrayBuffer(8)), HELD = 0, LET_GO = 1;
  const legacy = new DatabaseSync(file), core = new DatabaseSync(join(dir, "core.sqlite")), index = new DatabaseSync(join(dir, "memory-index.db"));
  let worker: InstanceType<typeof Worker> | undefined;
  try {
    legacy.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE memory_meta(id INTEGER PRIMARY KEY);
      CREATE TABLE memory_records(id TEXT, version INTEGER, text TEXT, PRIMARY KEY(id,version)); INSERT INTO memory_records VALUES('r',1,'${words}')`);
    index.exec(`CREATE TABLE entries(text TEXT); INSERT INTO entries VALUES('${words}')`); index.close();
    worker = new Worker(`const { workerData: { file, shared, sql, holdMs, untilEmpty } } = require("node:worker_threads"); const { DatabaseSync } = require("node:sqlite"); const flags = new Int32Array(shared);
      const db = new DatabaseSync(file); for (const part of sql.split("; ")) part.startsWith("SELECT") ? db.prepare(part).get() : db.exec(part);
      Atomics.store(flags, 0, 1); Atomics.notify(flags, 0);
      while (untilEmpty && require("node:fs").statSync(untilEmpty).size > 0) Atomics.wait(flags, 1, 0, 2);
      Atomics.wait(flags, 1, 0, holdMs || 20000); db.exec("COMMIT"); db.close();`, { eval: true, workerData: { file: join(dir, on), shared: flags.buffer, sql, holdMs, untilEmpty: on === "messages.db" ? null : `${file}-wal` } });
    if (Atomics.wait(flags, HELD, 0, 20_000) === "timed-out") throw new Error("fixture: the other connection never held the file");
    legacy.exec("PRAGMA busy_timeout=4321");
    let got = { purged: 0, flushed: false }, thrown: string | undefined;
    try { got = purgeLegacyV14(core, legacy, dir); } catch (error) { thrown = String(error); }
    expect({ thrown, purged: got.purged > 0, flushed: got.flushed, done: core.prepare("SELECT count(*) AS n FROM legacy_purged").get()?.n, index: readFileSync(join(dir, "memory-index.db")).includes(words) }, name).toEqual({ thrown: undefined, ...wanted });
    expect(legacy.prepare("PRAGMA busy_timeout").get()?.timeout, `${name}: the shared connection keeps its own wait`).toBe(4321);
  } finally {
    Atomics.store(flags, LET_GO, 1); Atomics.notify(flags, LET_GO);
    await worker?.terminate();
    legacy.close(); core.close(); rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
