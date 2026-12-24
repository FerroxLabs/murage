// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-mem1019 (MAIN-RULING :6822: an out-of-shape derived object is repaired at open, never refused). Producer: schema.ts
// repairDerivedAtOpen; consumer: database.ts open (memory set aside on MEMORY_SCHEMA_UNSUPPORTED).
// Through the real server (spawned on a data folder): a home whose recall pending table lost its index and triggers, or has other text,
// or whose checks table has the candidate column under other text, opens with memory in use (no hold), the owner's memory item is still
// there, and the derived objects are back to the 1.0.19 text (the open keeping every checks row is upgrade-from-1019.test.ts). On the base (2761de4711) each damaged row fails at the
// hold assertion: the start sets memory aside (MEMORY_UNREADABLE_AT_OPEN). A healthy folder opens unchanged.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { powerBlockTestEnv } from "../testing/power-block-test.ts";
import { backupFixture } from "../testing/backup-fixture.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const posixOnly = describe.skipIf(process.platform === "win32");
const children: ChildProcess[] = [];
const parents: string[] = [];
type Row = { type: string; name: string; tbl_name: string; sql: string | null };
const SHIPPED = JSON.parse(readFileSync(new URL("./testing/schema-1019.json", import.meta.url), "utf8")) as Row[];
const shipped = (name: string) => SHIPPED.find(row => row.name === name)!.sql!;
const PENDING = ["memory_recall_view_pending", "memory_recall_pending_record", "memory_recall_view_pending_storage_i", "memory_recall_view_pending_storage_d"];
const MEMORY_TEXT = "The fixture keeps the blue kettle in the shed.";

/** A data folder with one bot, its conversation and one message (backup-fixture.ts), memory at this build's version, one owner memory
 *  item and one session check row. */
function dataFolder(): { parent: string; data: string } {
  const f = backupFixture();
  f.db.exec("INSERT OR IGNORE INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('scope-boot','bot','bot','[]',0)");
  f.db.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,valid_to,supersedes_id,created_at) VALUES('rec-boot',1,'scope-boot','fact',?,'owner-statement','active',0,0,NULL,NULL,0)").run(MEMORY_TEXT);
  f.db.exec(`INSERT INTO memory_session_checks(thread_id,driver_instance,native_session,reader_key,up_to,log_seq,recall_epoch,view_id,view_generation,view_digest,policy_revision,deletion_epoch,footprint,cites,seeding,checked)
    VALUES('thread','engine','session','reader',0,0,0,NULL,NULL,NULL,1,0,'{"v":2,"s":[],"dg":0}',0,0,0)`);
  f.db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); f.db.close();
  parents.push(f.parent);
  return { parent: f.parent, data: f.data };
}
function onFile<T>(data: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(data, "messages.db"));
  try { return run(db); } finally { try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { db.close(); } }
}
const rescueCopies = (parent: string) => readdirSync(parent).filter(name => name.startsWith("installation-rescue-"));

async function boot(parent: string, data: string): Promise<{ base: string; desktop: Record<string, string>; log: () => string; child: ChildProcess }> {
  const port = await freePortBlock([0, 1]);
  const home = join(parent, "home"); mkdirSync(home, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  let out = "";
  const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."),
    env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: data,
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  child.stdout!.on("data", c => (out += c)); child.stderr!.on("data", c => (out += c));
  let exited = false; child.once("exit", () => { exited = true; });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 60_000;
  let listening = false;
  while (!exited && Date.now() < deadline) {
    try { if ((await fetch(`${base}/api/health`)).ok) { listening = true; break; } } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  expect(listening, `server did not listen (exited=${exited}). log tail:\n${out.slice(-3000)}`).toBe(true);
  const proof = (await fetch(`${base}/api/desktop-secret`).then(r => r.json())) as { secret: string };
  return { base, desktop: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret }, log: () => out, child };
}
const health = async (base: string) => (await (await fetch(`${base}/api/health`)).json()) as { memoryIntegrity?: { hold: string | null } };

afterAll(async () => {
  for (const child of children) await waitForExit(child, { signal: "SIGTERM" });
  for (const parent of parents) await removeTempDir(parent);
});

posixOnly("a 1.0.19 home with an out-of-shape derived recall or proof object opens with memory in use (real server)", () => {
  const homes: Array<[string, (db: DatabaseSync) => void]> = [
    ["W-PENDING-PARTIAL: the pending table lost its index and triggers", db => {
      for (const name of PENDING.slice(1)) db.exec(`DROP ${name === "memory_recall_pending_record" ? "INDEX" : "TRIGGER"} ${name}`);
    }],
    ["W-PENDING-TEXT: the pending table has other text", db => {
      db.exec("DROP TABLE memory_recall_view_pending");
      db.exec(shipped("memory_recall_view_pending").replace("version INTEGER NOT NULL,PRIMARY KEY", "version INTEGER NOT NULL,extra INTEGER,PRIMARY KEY"));
      for (const name of PENDING.slice(1)) db.exec(shipped(name));
      db.exec("INSERT INTO memory_recall_view_pending VALUES('v','g',1,'rec-boot',1,NULL)");
    }],
    ["W-CHECKS-TEXT: the checks table has the candidate column under other text", db => {
      db.exec("ALTER TABLE memory_session_checks ADD COLUMN deny_generation INTEGER NOT NULL DEFAULT 0");
    }],
  ];
  for (const [name, damage] of homes) {
    it(`${name} -> memory in use, the owner's item kept, 1.0.19 objects back`, async () => {
      const { parent, data } = dataFolder();
      const bytes = onFile(data, db => { damage(db); return Number(db.prepare("SELECT bytes FROM memory_recall_storage WHERE id=1").get()!.bytes); });
      expect(bytes).toBeGreaterThanOrEqual(0);
      const server = await boot(parent, data);
      // THE behavioural assertion: memory is not set aside (base: MEMORY_UNREADABLE_AT_OPEN)
      expect((await health(server.base)).memoryIntegrity?.hold ?? null).toBeNull();
      const status = await fetch(`${server.base}/api/memory/status`, { headers: server.desktop });
      expect(`${status.status} ${(await status.text()).slice(0, 4000)}`).not.toMatch(/"held":true/);
      expect(server.log()).not.toMatch(/memory set aside/);
      expect(rescueCopies(parent)).toHaveLength(0);
      await waitForExit(server.child, { signal: "SIGTERM" });
      onFile(data, db => {
        expect({ ...db.prepare("SELECT text,state FROM memory_records WHERE id='rec-boot'").get() }).toEqual({ text: MEMORY_TEXT, state: "active" });
        for (const object of [...PENDING, "memory_session_checks"]) expect(String(db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(object)?.sql)).toBe(shipped(object));
        expect(Number(db.prepare("SELECT count(*) AS n FROM memory_recall_view_pending").get()!.n)).toBe(0);
        expect(Number(db.prepare("SELECT bytes FROM memory_recall_storage WHERE id=1").get()!.bytes)).toBe(0);
      });
      // a second start finds nothing left to repair and still opens with memory in use
      const again = await boot(parent, data);
      expect((await health(again.base)).memoryIntegrity?.hold ?? null).toBeNull();
      await waitForExit(again.child, { signal: "SIGTERM" });
    }, 180_000);
  }

  it("W-HEALTHY: a healthy folder opens unchanged (no hold, objects and rows as they were)", async () => {
    const { parent, data } = dataFolder();
    const before = onFile(data, db => db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name").all().map(row => ({ ...row })));
    const server = await boot(parent, data);
    expect((await health(server.base)).memoryIntegrity?.hold ?? null).toBeNull();
    await waitForExit(server.child, { signal: "SIGTERM" });
    onFile(data, db => {
      const after = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name").all().map(row => ({ ...row }));
      for (const object of [...PENDING, "memory_session_checks"]) expect(after.find(row => row.name === object)).toEqual(before.find(row => row.name === object));
      expect({ ...db.prepare("SELECT text,state FROM memory_records WHERE id='rec-boot'").get() }).toEqual({ text: MEMORY_TEXT, state: "active" });
    });
    expect(rescueCopies(parent)).toHaveLength(0);
  }, 180_000);
});
