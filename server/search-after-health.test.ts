// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlMurage } from "../scripts/control-murage.ts";
import { MESSAGE_SEARCH_DDL } from "./message-tables.ts";

// Observe successful commits on the serving connection without changing when they run.
const instrumentationSource = `
import { DatabaseSync } from "node:sqlite";
import { systemLoad } from ${JSON.stringify(new URL("./system-load.ts", import.meta.url).href)};
process.env.MURAGE_TURN_TRACE = "1";
systemLoad.overloaded = () => false;
const cleanup = new WeakMap();
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  const result = exec.call(this, sql);
  if (sql === "DROP TABLE IF EXISTS search_intents") cleanup.set(this, "state");
  if (sql === "DROP TABLE messages_fts_retired") cleanup.set(this, "index");
  if (sql === "COMMIT" && cleanup.has(this)) {
    console.log("[search-startup-test] " + cleanup.get(this) + "-commit");
    cleanup.delete(this);
  }
  return result;
};
`;

it.skipIf(process.platform === "win32")("invalidates old search before listen and erases its inherited index after first health", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource });
  try {
    await fixture.stop();
    const file = join(fixture.info.dataDir, "messages.db");
    const search = join(fixture.info.dataDir, "search.db");
    const old = new DatabaseSync(file);
    try {
      old.exec(MESSAGE_SEARCH_DDL);
      old.exec("INSERT INTO messages_fts(t) VALUES ('earlier fixture words')");
      old.exec("CREATE TABLE search_intents(seq INTEGER PRIMARY KEY, nonce INTEGER, rowid INTEGER, thread_key TEXT)");
      old.exec("INSERT INTO search_intents VALUES (1, 7, 1, NULL)");
      old.exec("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES ('search_owner','old-fixture',0,0)");
    } finally { old.close(); }
    writeFileSync(search, "earlier index");

    await fixture.restart();
    const log = () => readFileSync(fixture.info.logPath, "utf8");
    // MAIN :12699 H2: "the migration drops search_owner + search_intents (and search.db) in ONE transaction before the server listens".
    // The inherited in-file posting erase still waits for health.
    expect(existsSync(search)).toBe(false);
    // The client can receive the health response before the server logs its finish event.
    const erased = "[search-startup-test] index-commit";
    await expect.poll(log, { timeout: 20_000 }).toContain("phase=startup.health.answered ");
    await expect.poll(log, { timeout: 20_000 }).toContain(erased);
    const opening = log();
    const invalidated = opening.indexOf("[search-startup-test] state-commit");
    const listen = opening.indexOf("phase=startup.listen ");
    const health = opening.indexOf("phase=startup.health.answered ");
    expect(invalidated, opening).toBeGreaterThan(-1);
    expect(listen, opening).toBeGreaterThan(invalidated);
    expect(health, opening).toBeGreaterThan(listen);
    expect(opening.indexOf(erased), opening).toBeGreaterThan(health);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='search_intents' OR name GLOB 'messages_fts*'").all()).toEqual([]);
      expect(db.prepare("SELECT name FROM transcript_index_state WHERE name='search_owner'").all()).toEqual([]);
    } finally { db.close(); }
    expect(log()).toMatch(/\[startup\] writes before first health=0\b/);
    const doctor = await runControlMurage(["doctor", "--url", fixture.info.url], {
      env: { ...process.env, MURAGE_DATA_DIR: fixture.info.dataDir },
    });
    expect(doctor).toMatchObject({ ok: true, availableEngines: ["verification"] });
  } finally { await fixture.close(); }
}, 120_000);
