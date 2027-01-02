// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.20 downgrade message, server side of the start path: the real database() open on a data folder a newer Murage saved.
// - every start of a released build raises DATA_DIR/data-version.json to its version, never lowers it (so an older build can name the newer one);
// - a memory schema newer than this build reads ends the start with a blocked note carrying MEMORY_SCHEMA_NEWER, not the generic
//   MEMORY_MIGRATION_FAILED the shell would answer with its restore page; the refusal leaves messages.db byte for byte as it was.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database, memoryHoldCode } from "./database.ts";
import { MEMORY_OPEN_HOLD, RESCUE_MARKER } from "./memory/open-set-aside.ts";
import { MEMORY_SCHEMA_VERSION } from "./memory/schema.ts";
import { readMemoryUpgradeStatus } from "../electron/memory-upgrade-status.mjs";
import { stopWalMaintenance } from "./wal-maintenance.ts";
import { stopFileWorkers } from "./shutdown-seal.ts";

const MARKER = join(DATA_DIR, "data-version.json");
const files = () => ["messages.db", "messages.db-wal", "messages.db-shm", "data-version.json", "memory-upgrade-status.json", RESCUE_MARKER].map(name => join(DATA_DIR, name));
const marker = () => existsSync(MARKER) ? JSON.parse(readFileSync(MARKER, "utf8")) : null;
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
let savedVersion: string | undefined;
const rescueDirs: string[] = [];
async function closeAndDrain() {
  closeDatabase();
  expect(await stopWalMaintenance()).toBe(true);
  expect(await stopFileWorkers()).toBe(true);
}
async function reset() {
  await closeAndDrain();
  for (const file of files()) rmSync(file, { force: true });
  for (const dir of rescueDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}
beforeEach(async () => { savedVersion = process.env.MURAGE_APP_VERSION; await reset(); });
afterEach(async () => {
  if (savedVersion === undefined) delete process.env.MURAGE_APP_VERSION;
  else process.env.MURAGE_APP_VERSION = savedVersion;
  await reset();
});

it("a start of a released build writes the data-version marker, and an older start never lowers it", async () => {
  process.env.MURAGE_APP_VERSION = "1.0.20";
  database();
  expect(marker()).toEqual({ v: 1, newest: "1.0.20" });
  await closeAndDrain();
  // A newer build (1.0.21) started here since; this older 1.0.20 start opens the same data and must keep naming 1.0.21.
  writeFileSync(MARKER, JSON.stringify({ v: 1, newest: "1.0.21" }));
  database();
  expect(marker()).toEqual({ v: 1, newest: "1.0.21" });
  await closeAndDrain();
  // A start with no released version (a source run) leaves the marker alone.
  process.env.MURAGE_APP_VERSION = "dev";
  rmSync(MARKER, { force: true });
  database();
  expect(marker()).toBeNull();
});

it("memory a newer Murage saved ends the start with a MEMORY_SCHEMA_NEWER note and leaves messages.db unchanged", async () => {
  process.env.MURAGE_APP_VERSION = "1.0.20";
  database();
  await closeAndDrain();
  // Since 1b96336424, an unknown table at the current version sets memory aside. Use a newer schema for the downgrade refusal.
  const newer = MEMORY_SCHEMA_VERSION + 1;
  const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    const meta = raw.prepare("SELECT installation_id FROM memory_meta WHERE id=1").get()!;
    const shape = raw.prepare("SELECT sql FROM sqlite_schema WHERE name='memory_meta'").get()!;
    const triggers = raw.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='memory_meta' AND type='trigger'").all();
    raw.exec("PRAGMA foreign_keys=OFF; DROP TABLE memory_meta");
    raw.exec(String(shape.sql).replace(`CHECK(schema_version=${MEMORY_SCHEMA_VERSION})`, `CHECK(schema_version=${newer})`));
    raw.prepare("INSERT INTO memory_meta(id,schema_version,installation_id,mode) VALUES(1,?,?,'off')").run(newer, meta.installation_id);
    for (const trigger of triggers) raw.exec(String(trigger.sql));
    raw.exec("CREATE TABLE memory_future_rows(id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT INTO memory_future_rows(body) VALUES('kept'); PRAGMA wal_checkpoint(TRUNCATE)");
  } finally { raw.close(); }
  writeFileSync(MARKER, JSON.stringify({ v: 1, newest: "1.0.21" }));
  const before = sha(join(DATA_DIR, "messages.db"));
  expect(() => database()).toThrow(/^MEMORY_SCHEMA_NEWER/);
  const note = readMemoryUpgradeStatus(DATA_DIR, { pid: process.pid });
  expect(note).toMatchObject({ state: "blocked", code: "MEMORY_SCHEMA_NEWER", newerVersion: newer });
  expect(sha(join(DATA_DIR, "messages.db"))).toBe(before);
  expect(marker()).toEqual({ v: 1, newest: "1.0.21" });
  const check = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { expect(check.prepare("SELECT body FROM memory_future_rows").all()).toEqual([{ body: "kept" }]); } finally { check.close(); }
});

// 1.0.22 q1022-startmem replaced the refusal (MAIN-RULING 2026-11-25T16:12:48Z, board :6822: "only a truly unknown/newer schema refuses,
// and even then the app opens with memory set aside (q1022-startmem)"; :6796 "a memory read failure must NEVER stop the app opening";
// database.ts:423-428, open-set-aside.ts setsMemoryAside). A memory table this build does not know, at a schema version it does know, now
// opens with memory set aside: the unknown rows stay, the newer version stays named, and a raw rescue copy of the folder holds them first.
it("an unknown memory table at the current schema version keeps its rows and an untouched rescue copy", async () => {
  process.env.MURAGE_APP_VERSION = "1.0.20";
  database();
  await closeAndDrain();
  // What a newer build leaves that this one does not know: one more memory table (the shape 1.0.19's checkpoint tables had for 1.0.18).
  const raw = new DatabaseSync(join(DATA_DIR, "messages.db"));
  raw.exec("CREATE TABLE memory_future_rows(id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT INTO memory_future_rows(body) VALUES('kept'); PRAGMA wal_checkpoint(TRUNCATE)");
  raw.close();
  writeFileSync(MARKER, JSON.stringify({ v: 1, newest: "1.0.21" }));
  const before = sha(join(DATA_DIR, "messages.db"));
  const rescues = () => readdirSync(dirname(DATA_DIR)).filter(name => name.startsWith(`${basename(DATA_DIR)}-rescue-`));
  const earlier = new Set(rescues());
  expect(() => database()).not.toThrow();
  expect(memoryHoldCode()).toBe(MEMORY_OPEN_HOLD);
  const made = rescues().filter(name => !earlier.has(name));
  expect(made).toHaveLength(1);
  rescueDirs.push(join(dirname(DATA_DIR), made[0]!));
  // the rescue copy was taken before the start wrote anything: the folder's messages.db as it was
  expect(sha(join(dirname(DATA_DIR), made[0]!, "messages.db"))).toBe(before);
  await closeAndDrain();
  expect(marker()).toEqual({ v: 1, newest: "1.0.21" });
  const check = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { expect(check.prepare("SELECT body FROM memory_future_rows").all()).toEqual([{ body: "kept" }]); } finally { check.close(); }
});
