// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GitHub #50 (1.0.24 q1024-gh50): a backup refused with DATABASE_SCHEMA_UNSUPPORTED. A data folder first used by Murage 1.0.20 keeps
// 1.0.20's text for the three approval triggers: the refresh at open (decision/records.ts initializeApprovals) compared only version
// markers, which stayed the same while the body changed in 1.0.21, so every later start kept the old body and every backup refused it,
// without saying what it refused. The trigger texts are the ones a real 1.0.20 -> 1.0.21 -> 1.0.23 run left (testing/approval-triggers-1020.json).
//   W1 the real encrypted backup of that folder is produced; the live file is not changed by it (no trigger, no row).
//   W2 a database object this build does not know still refuses the backup, and the refusal names it (type and name, never its text).
//   W3 the real server started on that folder takes this build's trigger text, and no row changes.
//   W4 a trigger on a projection table (never compared) leaves the copy before a projection drop's cascade could fire it.
//   W5 the copy is inspected whole before each write that can fire a trigger (one row per write and per branch that copies on, SITES.md).
// On the base (07e0b38f40) W1 fails at the backup assertion (DATABASE_SCHEMA_UNSUPPORTED), W2 at the named-object assertion and W3 at
// the trigger-text assertion.
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";

import { removeTempDir, removeTempDirSync, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { powerBlockTestEnv } from "./testing/power-block-test.ts";
import { backupFixture } from "./testing/backup-fixture.ts";
import * as encryption from "./installation-backup-encryption.ts";
import { writeEncryptedInstallationBackup } from "./installation-encrypted-backup.ts";
import { inspectInstallationDatabase, memoryProofFailure } from "./installation-database-snapshot.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const OLD = (JSON.parse(readFileSync(join(SERVER_DIR, "testing", "approval-triggers-1020.json"), "utf8")) as { triggers: Record<string, string> }).triggers;
const NAMES = ["approval_card_insert", "approval_card_presented", "approval_card_update"];
const children: ChildProcess[] = [];
const parents: string[] = [];

const triggerSql = (db: DatabaseSync, name: string) => (db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name) as { sql: string } | undefined)?.sql;
const rows = (db: DatabaseSync) => JSON.stringify(db.prepare("SELECT thread_id,id,json FROM messages ORDER BY thread_id,id").all());
/** This build's own text for the three triggers, as a fresh database gets it. */
const FRESH = (() => { const f = backupFixture(); try { return Object.fromEntries(NAMES.map(name => [name, triggerSql(f.db, name)])); } finally { f.db.close(); removeTempDirSync(f.parent); } })();

/** A data folder shaped like a 1.0.23 install first used with 1.0.20: the approval triggers carry 1.0.20's text. */
function folder1023(extra?: (db: DatabaseSync) => void, triggers: "1.0.20" | "this build" = "1.0.20") {
  const f = backupFixture();
  if (triggers === "1.0.20") for (const name of NAMES) { f.db.exec(`DROP TRIGGER ${name}`); f.db.exec(OLD[name]); }
  extra?.(f.db);
  // precondition (not the witness): the old text is really there and differs from this build's
  if (triggers === "1.0.20") for (const name of NAMES) { expect(triggerSql(f.db, name)).toBe(OLD[name]); expect(OLD[name]).not.toBe(FRESH[name]); }
  f.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const before = rows(f.db);
  f.db.close();
  parents.push(f.parent);
  return { parent: f.parent, data: f.data, before };
}

/** The real encrypted backup path; only the age process is a pass-through (no fixture tool is needed). */
async function backupOutcome(parent: string, data: string): Promise<{ outcome: string; message: string }> {
  const encrypt = vi.spyOn(encryption, "encryptBackupStream").mockImplementation(async (_tool, _recipient, input, output) => { await pipeline(input, createWriteStream(output)); return undefined as never; });
  const decrypt = vi.spyOn(encryption, "decryptBackupFile").mockImplementation(async (_tool, _identity, input, output) => { copyFileSync(input, output); return undefined as never; });
  const archive = join(parent, `backup-${Date.now()}.age`);
  try {
    await writeEncryptedInstallationBackup(data, archive, { ageExecutable: "/nonexistent/age", identity: "AGE-SECRET-KEY-FIXTURE", recipient: "age1fixture", selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" } });
    return { outcome: existsSync(archive) ? "made" : "no file", message: "" };
  } catch (error) {
    const chain: string[] = []; for (let e: unknown = error; e && chain.length < 6; e = (e as { cause?: unknown }).cause) chain.push(String((e as Error).message));
    return { outcome: String((error as { code?: string }).code ?? (error as Error).message), message: chain.join(" | ") };
  } finally { encrypt.mockRestore(); decrypt.mockRestore(); }
}

async function boot(parent: string, data: string) {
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
  const deadline = Date.now() + 90_000;
  let listening = false;
  while (!exited && Date.now() < deadline) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) { listening = true; break; } } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 200));
  }
  return { listening, exited, log: () => out, child };
}

afterAll(async () => {
  for (const child of children) await waitForExit(child, { signal: "SIGTERM" });
  for (const parent of parents) await removeTempDir(parent);
});

describe("GitHub #50: a 1.0.23 install first used with 1.0.20 backs up", () => {
  it("W1 the real backup of a folder holding 1.0.20's approval triggers is produced; the live file is unchanged", async () => {
    const { parent, data, before } = folder1023();
    const result = await backupOutcome(parent, data);
    // THE behavioural assertion: on the base the backup is refused (DATABASE_SCHEMA_UNSUPPORTED)
    expect(result.outcome, result.message).toBe("made");
    const live = new DatabaseSync(join(data, "messages.db"));
    try {
      // a backup never edits the live file: the old triggers and every row are as they were (the copy alone took this build's text)
      for (const name of NAMES) expect(triggerSql(live, name)).toBe(OLD[name]);
      expect(rows(live)).toBe(before);
    } finally { live.close(); }
  }, 120_000);

  it("W2 an object this build does not know still refuses the backup, named by type and name, never by its text", async () => {
    const { parent, data } = folder1023(db => db.exec("CREATE TRIGGER fixture_unknown_trigger AFTER INSERT ON messages BEGIN SELECT 'fixture-body-canary'; END"));
    const warn = vi.spyOn(console, "warn");
    try {
      const result = await backupOutcome(parent, data);
      expect(result.outcome).toBe("DATABASE_SCHEMA_UNSUPPORTED");
      // THE behavioural assertion: the refusal says which object (on the base it says only the code)
      expect(result.message).toMatch(/DATABASE_SCHEMA_UNSUPPORTED: trigger fixture_unknown_trigger\)/);
      expect(warn.mock.calls.map(call => call.join(" ")).join("\n")).toMatch(/database schema refused: trigger fixture_unknown_trigger \(unknown\)/);
      expect(result.message + warn.mock.calls.flat().join(" ")).not.toMatch(/fixture-body-canary/);
    } finally { warn.mockRestore(); }
    // the same names reach a restore's inspection of such a file
    const db = new DatabaseSync(join(data, "messages.db"));
    try {
      let thrown: unknown;
      try { inspectInstallationDatabase(db); } catch (error) { thrown = error; }
      expect((thrown as { object?: unknown }).object).toEqual({ type: "trigger", name: "approval_card_insert" });
    } finally { db.close(); }
  }, 120_000);
});

describe("GitHub #50: no trigger the inspection does not compare fires on the backup copy", () => {
  it("W4 a trigger on a projection table that a drop cascade would fire never runs on the copy of a 1.0.23-shaped folder", async () => {
    // projection tables are derived data whose text the inspection never compares; a cascade from dropping one fires the child's trigger
    const { parent, data } = folder1023(db => db.exec(`CREATE TABLE retired1_inbox_items(source_key TEXT PRIMARY KEY);
      CREATE TABLE retired2_inbox_keys(k TEXT PRIMARY KEY, item TEXT REFERENCES retired1_inbox_items(source_key) ON DELETE CASCADE);
      INSERT INTO retired1_inbox_items VALUES('fixture'); INSERT INTO retired2_inbox_keys VALUES('fixture','fixture');
      CREATE TRIGGER retired2_fixture_fired AFTER DELETE ON retired2_inbox_keys BEGIN SELECT RAISE(ABORT,'fixture-cascade-trigger-fired'); END;`));
    const result = await backupOutcome(parent, data);
    // THE assertion (regression guard for the staged path, not a base witness): the copy is made and the trigger never fired
    expect(result.outcome, result.message).toBe("made");
  }, 120_000);
});

// W5 (one row per trigger-firing write of the staged copy before its final inspection, SITES.md): the copy of a 1.0.23-shaped folder
// also holds an object this build does not know, a trigger that fires on that write. The whole inspection runs on the copy right after
// the older definitions are replaced and before that write, so the backup is refused naming the object and the trigger never fires.
// Without that inspection (or with it after the write) the trigger fires on the copy and the backup fails unnamed.
const INTENTS_TRIGGER = `INSERT INTO search_intents(nonce,rowid,thread_key) VALUES(1,NULL,'fixture');
      CREATE TRIGGER fixture_intents_fired AFTER DELETE ON search_intents BEGIN SELECT RAISE(ABORT,'fixture-trigger-fired'); END;`;
const W5_SITES: Array<{ site: string; sql: string; names: RegExp; triggers?: "this build"; memoryProof?: boolean }> = [
  { site: "projection drop (discardInboxProjection, its foreign-key cascade)", names: /(?:table|trigger) fixture_cascade_(?:child|fired)/,
    sql: `CREATE TABLE retired1_inbox_items(source_key TEXT PRIMARY KEY);
      CREATE TABLE fixture_cascade_child(k TEXT PRIMARY KEY, item TEXT REFERENCES retired1_inbox_items(source_key) ON DELETE CASCADE);
      INSERT INTO retired1_inbox_items VALUES('fixture'); INSERT INTO fixture_cascade_child VALUES('fixture','fixture');
      CREATE TRIGGER fixture_cascade_fired AFTER DELETE ON fixture_cascade_child BEGIN SELECT RAISE(ABORT,'fixture-trigger-fired'); END;` },
  { site: "search intents delete (settleFtsCopy)", names: /trigger fixture_intents_fired/, sql: INTENTS_TRIGGER },
  // an install with email holds this build's email_payloads table (server/email/email-store.ts), which the inspection accepts
  { site: "email rows delete (sanitizeStagedEmailRows, beforeVacuum)", names: /trigger fixture_email_fired/,
    sql: `CREATE TABLE IF NOT EXISTS email_payloads (send_id TEXT NOT NULL, part INTEGER NOT NULL, name TEXT, content_type TEXT, size INTEGER NOT NULL, sha256 TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(send_id, part)) WITHOUT ROWID;
      INSERT INTO email_payloads(send_id,part,name,content_type,size,sha256,data) VALUES('fixture',0,NULL,NULL,0,'0',x'');
      CREATE TRIGGER fixture_email_fired AFTER DELETE ON email_payloads BEGIN SELECT RAISE(ABORT,'fixture-trigger-fired'); END;` },
  // the other branches where the first inspection stops before it has read the whole schema and the copy still goes on (this build's
  // own trigger text, memory in the file): memory left out of the copy (1.0.22), and memory rows still to be set aside
  { site: "memory left out, search intents delete", names: /trigger fixture_intents_fired/, sql: INTENTS_TRIGGER, triggers: "this build", memoryProof: false },
  { site: "memory row set aside, search intents delete", names: /trigger fixture_intents_fired/, triggers: "this build", memoryProof: true,
    sql: `PRAGMA foreign_keys=OFF; INSERT INTO memory_learning_events(id,scope_id,kind,created_at) VALUES('e1','scope-gone','activated',1); PRAGMA foreign_keys=ON;
      ${INTENTS_TRIGGER}` },
];

describe("GitHub #50: the backup copy is inspected whole before its first write that can fire a trigger", () => {
  it.each(W5_SITES)("W5 $site: an unknown trigger on that write is refused by name and never fires on the copy", async ({ sql, names, triggers, memoryProof }) => {
    const { parent, data } = folder1023(db => db.exec(sql), triggers);
    if (memoryProof !== undefined) {
      // precondition (not the witness): the branch the row names is the one the first inspection takes
      const live = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
      try { expect(memoryProofFailure(live) !== null).toBe(memoryProof); } finally { live.close(); }
    }
    const result = await backupOutcome(parent, data);
    // THE behavioural assertion: refused before the write, naming the object (a fired trigger fails the copy as DATABASE_SNAPSHOT_FAILED)
    expect(result.message, result.outcome).toMatch(new RegExp(`DATABASE_SCHEMA_UNSUPPORTED: ${names.source}\\)`));
    expect(result.message).not.toMatch(/fixture-trigger-fired/);
  }, 120_000);
});

describe.skipIf(process.platform === "win32")("GitHub #50: the real server takes this build's approval trigger text", () => {
  it("W3 a start on the 1.0.23-shaped folder replaces 1.0.20's trigger text with this build's; no row changes", async () => {
    const { parent, data, before } = folder1023();
    const server = await boot(parent, data);
    expect(server.listening, `server did not listen (exited=${server.exited}). log tail:\n${server.log().slice(-3000)}`).toBe(true);
    await waitForExit(server.child, { signal: "SIGTERM" });
    const db = new DatabaseSync(join(data, "messages.db"));
    try {
      // THE behavioural assertion: on the base the start keeps 1.0.20's text (the markers match)
      for (const name of NAMES) expect(triggerSql(db, name), name).toBe(FRESH[name]);
      expect(rows(db)).toBe(before);
    } finally { db.close(); }
    // and that folder now backs up as it is
    expect((await backupOutcome(parent, data)).outcome).toBe("made");
  }, 180_000);
});
