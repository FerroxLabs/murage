import { initializeMessageTables } from "./message-tables.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { acquireDataDirLease } from "../electron/data-dir-lease.mjs";
import { assertRestoreReviewed } from "../electron/restore-review.mjs";
import { stepBackTarget } from "../electron/previous-release.mjs";
import { downgradeInstallationMemorySchema, MEMORY_DOWNGRADE_GO_THROUGH_102, MEMORY_DOWNGRADE_GO_THROUGH_102_LINE } from "./installation-memory-downgrade.ts";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { MEMORY_SCHEMA_V1, MEMORY_SCHEMA_VERSION, migrateMemorySchema, validateMemorySchema } from "./memory/schema.ts";
import { finishRevocationIndexAtStartup } from "./memory/revocation-index.ts";
import { initializePendingDelegations } from "./pending-delegations-schema.ts";
import { initializeOwnerDeletions } from "./owner-deletions.ts";
import { haveV101, V101 } from "./testing/pm-sends-v101.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/installation-recovery.ts", import.meta.url));
const roots: string[] = [];
afterEach(async () => { for (const path of roots.splice(0)) removeTempDirSync(path); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "murage-backup-cli-"));
  roots.push(root);
  const data = join(root, "installation with spaces");
  mkdirSync(data);
  writeFileSync(join(data, "config.json"), '{"profile":{"name":"Fixture"},"flux":{"apiKey":"never-print-this-canary"}}');
  return { root, data, target: join(root, "backup with spaces.zip") };
}
const run = (args: string[], env?: Record<string, string>) => exec(process.execPath, [cli, ...args], {  timeout: 20_000, ...(env ? { env: { ...process.env, ...env } } : {}), windowsHide: true });

it("backs up and inspects an explicit offline installation through the real CLI", async () => {
  const f = fixture();
  const original = readFileSync(join(f.data, "config.json"));
  const saved = await run(["backup", "--data-dir", f.data, "--output", f.target]);
  const inspected = await run(["inspect", "--archive", f.target]);
  const planned = await run(["plan-restore", "--archive", f.target]);
  expect(saved.stdout + saved.stderr + inspected.stdout + inspected.stderr).not.toContain("never-print-this-canary");
  expect(JSON.parse(saved.stdout)).toMatchObject({ ok: true, operation: "backup", restorePolicy: "paused-review-required" });
  expect(JSON.parse(inspected.stdout)).toMatchObject({ ok: true, operation: "inspect", sha256: JSON.parse(saved.stdout).sha256, activationAvailable: false });
  expect(JSON.parse(planned.stdout)).toMatchObject({ ok: true, operation: "plan-restore", sha256: JSON.parse(saved.stdout).sha256, activationAvailable: false });
  expect(planned.stdout + planned.stderr).not.toContain("never-print-this-canary");
  expect(readFileSync(join(f.data, "config.json"))).toEqual(original);
});

it("exports damaged bytes privately without claiming a restorable backup", async () => {
  const f = fixture();
  const damaged = '{"secret":"damaged-private-canary",';
  writeFileSync(join(f.data, "config.json"), damaged);
  const result = await run(["export-damaged", "--data-dir", f.data, "--output", f.target]);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, operation: "export-damaged", complete: false,
    activationAvailable: false, restorePolicy: "preservation-only-no-restore", warning: expect.stringContaining("Do not share") });
  expect(result.stdout + result.stderr).not.toContain("damaged-private-canary");
  expect(readFileSync(join(f.data, "config.json"), "utf8")).toBe(damaged);
  await expect(run(["inspect", "--archive", f.target])).rejects.toMatchObject({ code: 1 });
});

it("fails clearly for active ownership, duplicate options or a restore without target and inspected hash", async () => {
  const f = fixture();
  const owner = acquireDataDirLease(f.data);
  try {
    await expect(run(["backup", "--data-dir", f.data, "--output", f.target])).rejects.toMatchObject({ code: 1 });
  } finally { owner.release(); }
  await expect(run(["inspect", "--archive", f.target, "--archive", f.target])).rejects.toMatchObject({ code: 1 });
  await expect(run(["restore", "--archive", f.target])).rejects.toMatchObject({ code: 1 });
});

it("requires an explicit new folder and tells the owner when the original is gone", async () => {
  const f = fixture();
  const saved = await installationRecoveryCommand(["backup", "--data-dir", f.data, "--output", f.target]);
  const missing = join(f.root, "disconnected", "original");
  const args = ["restore", "--data-dir", missing, "--archive", f.target, "--sha256", String(saved.sha256)];
  await expect(run(args)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Murage can't find your data folder. Reconnect the drive and try again.") });
  await expect(run(args)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("--target new") });
  await expect(installationRecoveryCommand([...args, "--target", "unknown"])).rejects.toThrow("Usage:");
  expect(readdirSync(f.root)).not.toContain("disconnected");
  await expect(installationRecoveryCommand([...args, "--target", "new"])).resolves.toMatchObject({ previousDataDir: null, activationAvailable: false });
});

for (const kind of ["dangling link", "missing drive root"]) it(`restore explains a ${kind} like a missing folder`, async () => {
  const f = fixture();
  const saved = await installationRecoveryCommand(["backup", "--data-dir", f.data, "--output", f.target]);
  const folder = join(f.root, "original"), away = join(f.root, "disconnected");
  if (kind === "dangling link") symlinkSync(away, folder, "junction");
  // Exercise the root lookup even on systems where the only filesystem root is always mounted.
  const env = kind === "missing drive root" ? { NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(`
    import path from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const parse = path.parse;
    path.parse = value => value === ${JSON.stringify(folder)} ? { ...parse(value), root: ${JSON.stringify(away)} } : parse(value);
    syncBuiltinESMExports();
  `) } : undefined;
  const before = readdirSync(f.root);
  await expect(run(["restore", "--data-dir", folder, "--archive", f.target, "--sha256", String(saved.sha256)], env))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringMatching(/RESTORE_DATA_FOLDER_MISSING.*Reconnect the drive.*--target new/) });
  expect(readdirSync(f.root)).toEqual(before);
});

it("restores the hash-bound archive inactive and rolls back byte-for-byte through real CLI processes", async () => {
  const f = fixture(), original = readFileSync(join(f.data, "config.json"));
  const saved = JSON.parse((await run(["backup", "--data-dir", f.data, "--output", f.target])).stdout);
  const restored = await run(["restore", "--data-dir", f.data, "--archive", f.target, "--sha256", saved.sha256]);
  expect(JSON.parse(restored.stdout)).toMatchObject({ ok: true, operation: "restore", status: "restored-review-required", activationAvailable: false });
  expect(restored.stdout + restored.stderr).not.toContain("never-print-this-canary");
  expect(readFileSync(join(f.data, "config.json"), "utf8")).not.toContain("never-print-this-canary");
  expect(() => assertRestoreReviewed(f.data)).toThrow();
  const rolledBack = await run(["rollback", "--data-dir", f.data]);
  expect(JSON.parse(rolledBack.stdout)).toMatchObject({ ok: true, operation: "rollback", status: "rolled-back" });
  expect(readFileSync(join(f.data, "config.json"))).toEqual(original);
  expect(() => assertRestoreReviewed(f.data)).not.toThrow();
});

it("names the damaged component without exposing receipt contents", async () => {
  const f = fixture();
  writeFileSync(join(f.data, "delegation-receipts.json"), '[{"private":"receipt-secret-canary"}]');
  let failure: any;
  try { await run(["backup", "--data-dir", f.data, "--output", f.target]); } catch (error) { failure = error; }
  expect(failure?.code).toBe(1);
  expect(JSON.parse(failure.stderr)).toMatchObject({ ok: false, error: "INVALID_INSTALLATION_RECORDS", component: "delegation-receipts.json" });
  expect(failure.stderr).not.toContain("receipt-secret-canary");
});

it("a delegated recovery child can backup, restore and roll back while the primary owner remains held", async () => {
  const f = fixture(), original = readFileSync(join(f.data, "config.json"));
  const owner = acquireDataDirLease(f.data);
  try {
    const saved = JSON.parse((await run(["backup", "--data-dir", f.data, "--output", f.target], owner.utilityServerLeaseEnvironment())).stdout);
    expect(() => acquireDataDirLease(f.data)).toThrow();
    const restored = JSON.parse((await run(["restore", "--data-dir", f.data, "--archive", f.target, "--sha256", saved.sha256], owner.utilityServerLeaseEnvironment())).stdout);
    expect(restored.activationAvailable).toBe(false);
    expect(() => acquireDataDirLease(f.data)).toThrow();
    await run(["rollback", "--data-dir", f.data], owner.utilityServerLeaseEnvironment());
    expect(readFileSync(join(f.data, "config.json"))).toEqual(original);
    expect(() => acquireDataDirLease(f.data)).toThrow();
  } finally { owner.release(); }
});

it("steps a stopped installation back with --to 10 and refuses a running or missing one; the tests' route still reaches v1", async () => {
  const f = fixture(), file = join(f.data, "messages.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id));");
  db.exec(MEMORY_SCHEMA_V1); db.exec("INSERT INTO memory_meta VALUES(1,1,'00000000-0000-4000-8000-000000000000',0,0,0,'active');");
  migrateMemorySchema(db); db.exec("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('t','m',1,'user','text','never-print-this-canary chat','{}');"); db.close();
  const missing = await run(["memory-downgrade", "--data-dir", join(f.root, "nowhere"), "--to", "10"]).catch(error => error);
  expect(missing.stderr).toContain("MEMORY_DATABASE_MISSING");
  const owner = acquireDataDirLease(f.data);
  const running = await run(["memory-downgrade", "--data-dir", f.data, "--to", "10"]).catch(error => error);
  owner.release();
  expect(running.stderr).toContain("LEASE");
  writeFileSync(join(f.data, "last-boot.json"), '{"v":1,"boot":"fixture-boot"}');
  const first = await run(["memory-downgrade", "--data-dir", f.data, "--to", "10"]);
  expect(first.stdout + first.stderr).not.toContain("never-print-this-canary");
  expect(JSON.parse(first.stdout)).toEqual({ ok: true, operation: "memory-downgrade", status: "downgraded", from: MEMORY_SCHEMA_VERSION, to: 10 });
  expect(readdirSync(f.data), "the downgraded folder has no boot note unknown to 1.0.2").not.toContain("last-boot.json");
  expect(await downgradeInstallationMemorySchema(f.data, 1, { testOnlyBefore102: true })).toMatchObject({ status: "downgraded", from: 10, to: 1 });
  expect(await downgradeInstallationMemorySchema(f.data, 1, { testOnlyBefore102: true })).toMatchObject({ status: "already-v1" });
  const check = new DatabaseSync(file);
  try {
    expect(check.prepare("SELECT schema_version FROM memory_meta").get()?.schema_version).toBe(1);
    expect(check.prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('memory_record_details','memory_learning_config')").get()?.n).toBe(0);
    expect(check.prepare("SELECT text FROM messages").get()?.text).toContain("chat");
  } finally { check.close(); }
  expect(() => acquireDataDirLease(f.data).release()).not.toThrow();
});

it.each([7,8,9,10,11,12])("supports a stopped-installation downgrade to v%s",async to=>{
 const f=fixture(),db=new DatabaseSync(join(f.data,"messages.db"));initializeMessageTables(db);migrateMemorySchema(db);
 const chats=[['thread-a','owner-line',1,'user','text','kept owner chat','{"text":"kept owner chat"}'],['thread-a','bot-line',2,'bot','text','kept bot reply','{"text":"kept bot reply"}'],['thread-b','owner-line',3,'user','text','kept other chat café','{"text":"kept other chat café"}']];
 const insert=db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)");
 for(const chat of chats)insert.run(...chat);
 db.prepare("INSERT INTO thread_state(thread_id,active_leaf_id) VALUES(?,?)").run('thread-a','bot-line');
 db.exec("INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES('kept-scope','conversation','thread-a','[]',0); INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,created_at) VALUES('kept-record',1,'kept-scope','fact','kept memory content','owner-statement','active',0,1,1)");
 const memoryRows=db.prepare("SELECT * FROM memory_records WHERE id='kept-record'").all();
 const memoryScope=db.prepare("SELECT * FROM memory_scopes WHERE id='kept-scope'").all();
 expect(memoryRows).toHaveLength(1);expect(memoryScope).toHaveLength(1);
 expect(()=>validateMemorySchema(db)).not.toThrow();
 const preservedTables=['messages','thread_state'];
 // The older transcript schema removes its derived seq and turn_id columns.
 const columns=preservedTables.map(table=>db.prepare(`PRAGMA table_info(${table})`).all().filter(column=>column.name!=='seq'&&column.name!=='turn_id'));
 // Search is derived and rebuilt by the older version; the transcript tables and bytes are durable.
 const durableSchema=db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name IN ('messages','thread_state') ORDER BY name").all().map(row=>({...row,sql:String(row.sql).replace(/, (?:seq INTEGER|turn_id TEXT)/g,'')}));
 expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='memory_source_lsn'").all()).toHaveLength(1);
 db.close();
 const result=await run(["memory-downgrade","--data-dir",f.data,"--to",String(to)]);
 expect(JSON.parse(result.stdout)).toMatchObject({status:"downgraded",from:MEMORY_SCHEMA_VERSION,to});
 const after=new DatabaseSync(join(f.data,"messages.db"),{readOnly:true});
 try {
  expect(after.prepare("SELECT name FROM sqlite_schema WHERE name IN ('messages','messages_fts') ORDER BY name").all()).toEqual([{name:'messages'},{name:'messages_fts'}]);
  expect(after.prepare("SELECT thread_id,id,at,role,kind,text,json FROM messages ORDER BY at").all()).toEqual(chats.map(([thread_id,id,at,role,kind,text,json])=>({thread_id,id,at,role,kind,text,json})));
  expect(after.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name IN ('messages','thread_state') ORDER BY name").all()).toEqual(durableSchema);
  expect(preservedTables.map(table=>after.prepare(`PRAGMA table_info(${table})`).all())).toEqual(columns);
  expect(after.prepare("SELECT * FROM thread_state").all()).toEqual([{thread_id:'thread-a',active_leaf_id:'bot-line'}]);
  expect(after.prepare("SELECT * FROM memory_records WHERE id='kept-record'").all()).toEqual(memoryRows);
  expect(after.prepare("SELECT * FROM memory_scopes WHERE id='kept-scope'").all()).toEqual(memoryScope);
  expect(after.prepare("SELECT schema_version FROM memory_meta").get()?.schema_version).toBe(to);
  expect(after.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_source_lsn','memory_capture_deferred','memory_recall_epoch')").all()).toEqual([]);
  expect(after.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
 } finally {after.close();}
});
it.each([2,3,6] as const)("the tests' route steps a file to v%s",async to=>{
 const f=fixture(),db=new DatabaseSync(join(f.data,"messages.db"));initializeMessageTables(db);migrateMemorySchema(db);db.close();
 expect(await downgradeInstallationMemorySchema(f.data,to,{testOnlyBefore102:true})).toMatchObject({status:"downgraded",from:MEMORY_SCHEMA_VERSION,to});
});

/** Every name and every byte under a folder, read directly (no SQLite open, which could itself touch the file). */
function folderBytes(root: string, under = ""): Record<string, string> {
  const seen: Record<string, string> = {};
  for (const entry of readdirSync(join(root, under), { withFileTypes: true })) {
    const name = join(under, entry.name);
    if (entry.isDirectory()) Object.assign(seen, folderBytes(root, name));
    else seen[name] = readFileSync(join(root, name)).toString("base64");
  }
  return seen;
}
/** A current file with something for each early step of the command to change, were it to run: the search index, the routine state line, a provider session, a root note. */
function currentInstallation() {
  const f = fixture(), db = new DatabaseSync(join(f.data, "messages.db"));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id));");
  migrateMemorySchema(db, "active");
  initializePendingDelegations(db); initializeOwnerDeletions(db);
  db.exec("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('t','m',1,'user','text','kept chat','{}')");
  db.exec("INSERT INTO pending_delegations(id, source_thread_id, to_bot_id, from_bot_id, phase, retry_at, item) VALUES('h1','t','peer','sender','fresh',NULL,'{\"toBotId\":\"peer\",\"message\":\"m\",\"depth\":0,\"attempts\":0}')");
  db.close();
  writeFileSync(join(f.data, "routines.json"), JSON.stringify({ routines: [{ id: "r1", nextRunAt: 1 }] }));
  writeFileSync(join(f.data, "bots.json"), JSON.stringify([{ id: "b1", resumeCursors: { drv: "sess-1" }, resumeSeals: { drv: "seal" } }]));
  writeFileSync(join(f.data, "owner-prefs.json"), '{"calm":true}');
  mkdirSync(join(f.data, "health")); writeFileSync(join(f.data, "health", "counters"), "12");
  return f;
}

it("a captured restore journal makes the CLI print the exact instruction to finish recovery in this version", async () => {
  const f = currentInstallation();
  writeFileSync(join(f.data, "restore-job.json"), JSON.stringify({ version: 1, id: "job-X", archiveId: "arc1", source: "local", phase: "captured", at: 1_800_000_000_000 }));
  const before = folderBytes(f.data);
  const refused = await run(["memory-downgrade", "--data-dir", f.data, "--to", "10"]).catch(error => error);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toBe("");
  expect(JSON.parse(refused.stderr)).toEqual({
    ok: false,
    error: "DOWNGRADE_RESTORE_OPEN",
    message: "A restore has not finished. Open this version of Murage to finish recovery, then try going back to the earlier version.",
  });
  expect(folderBytes(f.data)).toEqual(before);
});

// Going back to 1.0.1 or older goes through 1.0.2's own command: this build's step to that shape gives a file 1.0.1's inspector does not accept.
it.each([[[]], [["--to", "1"]], [["--to", "2"]], [["--to", "3"]], [["--to", "4"]], [["--to", "5"]], [["--to", "6"]]] as Array<[string[]]>)("memory-downgrade %j says to go through 1.0.2 first, and every byte of the folder stays as it was", async form => {
  const f = currentInstallation(), before = folderBytes(f.data);
  expect(before["messages.db"]?.length).toBeGreaterThan(0);
  const refused = await run(["memory-downgrade", "--data-dir", f.data, ...form]).catch(error => error);
  expect(refused.code).toBe(1);
  expect(refused.stdout).toBe("");
  expect(JSON.parse(refused.stderr)).toEqual({ ok: false, error: MEMORY_DOWNGRADE_GO_THROUGH_102, message: MEMORY_DOWNGRADE_GO_THROUGH_102_LINE });
  expect(folderBytes(f.data)).toEqual(before);
  // and the same folder steps back to 1.0.2's shape afterwards
  expect(JSON.parse((await run(["memory-downgrade", "--data-dir", f.data, "--to", "10"])).stdout)).toMatchObject({ status: "downgraded", to: 10 });
});

it("the refusal also holds where the command is called in-process and at the function itself, before the lease", async () => {
  const f = currentInstallation(), before = folderBytes(f.data);
  const owner = acquireDataDirLease(f.data); // a held lease would say LEASE if the refusal came after it
  try {
    await expect(installationRecoveryCommand(["memory-downgrade", "--data-dir", f.data, "--to", "6"])).rejects.toMatchObject({ code: MEMORY_DOWNGRADE_GO_THROUGH_102 });
    await expect(installationRecoveryCommand(["memory-downgrade", "--data-dir", f.data])).rejects.toMatchObject({ code: MEMORY_DOWNGRADE_GO_THROUGH_102 });
    await expect(downgradeInstallationMemorySchema(f.data, 6)).rejects.toThrow(MEMORY_DOWNGRADE_GO_THROUGH_102_LINE);
  } finally { owner.release(); }
  const after = folderBytes(f.data);
  for (const name of Object.keys(before)) expect(after[name], name).toBe(before[name]);
});

it("the refusal is three plain sentences, and the Help menu's step stays --to 10", async () => {
  expect(MEMORY_DOWNGRADE_GO_THROUGH_102_LINE).not.toMatch(/—|\bsafe\b|\bfree\b|_/i);
  expect(MEMORY_DOWNGRADE_GO_THROUGH_102_LINE.split(/[.!?]\s/)).toHaveLength(3);
  const main = readFileSync(new URL("../electron/main.mjs", import.meta.url), "utf8");
  // MAIN RULING INT-CONFLICT-DEFAULT 9f6d2a93c9 b63dd2f29e: the reviewed menu keeps explicit older-target 10 alongside previous-target 13.
  // 1.0.25 adds the 1.0.24 step back (--to 14, its own Help item, memcore-step-back-desktop-1025.test.ts); 1.0.26 adds the 1.0.25 step back
  // (--to 15, its own Help item, stepback25-1026.test.ts W-STEPBACK25-DESKTOP-*, MAIN-RULING :34079); 10 and 13 are unchanged.
  expect(main).toContain('operation === "memory-downgrade" ? ["memory-downgrade", "--data-dir", dataDirectory, "--to", parameters.to]');
  expect(main).toContain('runDesktopRecovery("memory-downgrade", { to })');
  // the one table of releases and their steps (electron/previous-release.mjs); 1.0.27 adds the 1.0.26 step back (--to 16), 1.0.28 the 1.0.27 one (the same format)
  expect(["1.0.2", "1.0.18", "1.0.24", "1.0.25", "1.0.26", "1.0.27", "1.0.28"].map(stepBackTarget)).toEqual(["10", "13", "14", "15", "16", "16", "16"]);
});

it("only test files take the tests' route to a target of 6 or below", async () => {
  const offenders: string[] = [];
  const walk = (dir: URL) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) { if (entry.name !== "testing" && entry.name !== "node_modules") walk(new URL(`${entry.name}/`, dir)); continue; }
      if (!/\.(ts|tsx|mts|mjs|js)$/.test(entry.name) || /\.test\.|\.node-test\./.test(entry.name)) continue;
      const url = new URL(entry.name, dir);
      if (readFileSync(url, "utf8").includes("testOnlyBefore102")) offenders.push(fileURLToPath(url).split(/[\\/]/).slice(-2).join("/"));
    }
  };
  for (const dir of ["../server/", "../scripts/", "../electron/", "../shared/"]) walk(new URL(dir, import.meta.url));
  expect(offenders).toEqual(["server/installation-memory-downgrade.ts"]);
});

// "Prepare to reinstall Murage 1.0.1" in the 1.0.2 app (afbf549ba electron/main.mjs) runs memory-downgrade --to 6, because the 1.0.1 tag (d950cbf67)
// has MEMORY_SCHEMA_VERSION 6 and refuses anything newer. This build's command refuses that target; the tests' route keeps the rewind proved.
// The step traverses v9 (the open-turns table), v8 (the revocation index) and v7.
it("the step to schema 6 leaves a file at exactly the version 1.0.1 reads, with the 1.0.2-only objects gone and the data kept", async () => {
  const f = fixture(), file = join(f.data, "messages.db");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id));");
  migrateMemorySchema(db, "active");
  db.exec("INSERT INTO memory_scopes VALUES('w','workspace','owner','[]',0)");
  db.exec("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES('t','m',1,'user','text','kept chat','{}')");
  // the 1.0.2 application objects 1.0.1 does not know (hand-off queue, deletion records) leave with the memory objects
  initializePendingDelegations(db); initializeOwnerDeletions(db);
  db.exec("INSERT INTO pending_delegations(id, source_thread_id, to_bot_id, from_bot_id, phase, retry_at, item) VALUES('h1','t','peer','sender','fresh',NULL,'{\"toBotId\":\"peer\",\"message\":\"m\",\"depth\":0,\"attempts\":0}')");
  // a finished 1.0.2 start: every receipt indexed, lookup index built, ready flag set
  finishRevocationIndexAtStartup(db);
  expect(db.prepare("SELECT ready FROM memory_revocation_index_build").get()?.ready).toBe(1);
  expect(db.prepare("SELECT schema_version FROM memory_meta").get()?.schema_version).toBe(MEMORY_SCHEMA_VERSION);
  const objectsBefore = (db.prepare("SELECT name FROM sqlite_schema").all() as Array<{ name: string }>).map(row => row.name);
  db.close();
  expect(await downgradeInstallationMemorySchema(f.data, 6, { testOnlyBefore102: true })).toEqual({ status: "downgraded", from: MEMORY_SCHEMA_VERSION, to: 6, handoffs: 1, handoffsStarted: 0 });
  expect(await downgradeInstallationMemorySchema(f.data, 6, { testOnlyBefore102: true })).toMatchObject({ status: "already-v6", from: 6, to: 6 });
  const check = new DatabaseSync(file);
  try {
    // 1.0.1 checks schema_version <= 6 (MEMORY_SCHEMA_NEWER otherwise) and validates its own shape
    expect(check.prepare("SELECT schema_version FROM memory_meta").get()?.schema_version).toBe(6);
    const names = new Set((check.prepare("SELECT name FROM sqlite_schema").all() as Array<{ name: string }>).map(row => row.name));
    // every memory object this build creates that the real 1.0.1 (git archive d950cbf67, the same migration run by its own code) does not, plus the revocation
    // lookup index: computed, not listed by hand. Without the extracted 1.0.1 the list that was checked against it is used.
    let gone = ["memory_disclosure_refs", "memory_disclosure_refs_bundle", "memory_disclosure_refs_ref", "memory_disclosure_refs_delete", "memory_disclosure_refs_insert", "memory_disclosure_refs_update",
      "memory_disclosures_state", "memory_revocation_index_build", "memory_root_set_compaction", "memory_root_set_parents", "memory_root_set_parents_parent", "memory_session_roots_set",
      "memory_open_turns", "memory_open_turns_build", "memory_open_turns_thread", "memory_open_turns_boot", "memory_open_turns_insert", "memory_open_turns_keep", "memory_open_turns_close", "memory_open_turns_delete"];
    if (haveV101) {
      const specifier = join(V101, "server", "memory", "schema.ts");
      const old101 = await import(/* @vite-ignore */ specifier) as { migrateMemorySchema(db: DatabaseSync, mode?: "active"): unknown };
      const reference = new DatabaseSync(":memory:");
      try {
        reference.exec("CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id));");
        old101.migrateMemorySchema(reference, "active");
        const known = new Set((reference.prepare("SELECT name FROM sqlite_schema").all() as Array<{ name: string }>).map(row => row.name));
        gone = objectsBefore.filter(name => name.startsWith("memory_") && !known.has(name));
      } finally { reference.close(); }
      expect(gone.length).toBeGreaterThan(5);
      expect(gone).toContain("memory_revocation_index_build");
    }
    for (const name of gone) expect(names.has(name), name).toBe(false);
    expect(check.prepare("SELECT text FROM messages").get()?.text).toBe("kept chat");
    // none of the application objects 1.0.1 does not know remain, and the waiting hand-off went back to the file 1.0.1 reads
    for (const gone of ["pending_delegations", "pending_delegations_import", "owner_deleted_threads", "pd_thread", "pd_started"]) expect(names.has(gone), gone).toBe(false);
    expect(JSON.parse(readFileSync(join(f.data, "delegations.json"), "utf8"))).toEqual({ t: [expect.objectContaining({ id: "h1", toBotId: "peer" })] });
  } finally { check.close(); }
  // the next 1.0.2 start brings the derived objects back
  const again = new DatabaseSync(file);
  try {
    migrateMemorySchema(again);
    expect(again.prepare("SELECT schema_version FROM memory_meta").get()?.schema_version).toBe(MEMORY_SCHEMA_VERSION);
    expect(again.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='memory_revocation_index_build'").get()?.n).toBe(1);
  } finally { again.close(); }
});
it("memory-downgrade --to 10 steps 1.0.3 back to 1.0.2 without the 1.0.1 application rewind, and refuses a target it does not know",async()=>{
 const f=fixture(),db=new DatabaseSync(join(f.data,"messages.db"));initializeMessageTables(db);migrateMemorySchema(db);db.close();
 expect(JSON.parse((await run(["memory-downgrade","--data-dir",f.data,"--to","10"])).stdout)).toEqual({ok:true,operation:"memory-downgrade",status:"downgraded",from:MEMORY_SCHEMA_VERSION,to:10});
 expect(JSON.parse((await run(["memory-downgrade","--data-dir",f.data,"--to","10"])).stdout)).toMatchObject({status:"already-v10",from:10,to:10});
 // 11 (1.0.3 before the lineage door epoch) is a target since memory schema 12, 12 (1.0.3 to 1.0.6) since 13, 13 (1.0.17) since 1.0.18,
 // 14 (the step back from 1.0.25 to 1.0.24, memcore/step-back.ts) since 1.0.25, 15 (the step back from 1.0.26, installation-recovery-command.ts
 // stepBackMemoryFormatTo15) since 1.0.26 (portl5 5d2c1fdbd0), 16 (the step back from 1.0.27, stepBackTo1026) since 1.0.27; 17 is not
 const refused=await run(["memory-downgrade","--data-dir",f.data,"--to","17"]).catch(error=>error);
 expect(refused.stderr).toContain("--to 7|8|9|10|11|12|13|14 |");
 // and one below the oldest target (MAIN-RULING 11:12Z on :34009 (4)): refused, sent through 1.0.2 (installation-memory-downgrade.ts refuseStepBefore102)
 const below=await run(["memory-downgrade","--data-dir",f.data,"--to","6"]).catch(error=>error);
 expect(JSON.parse(below.stderr)).toMatchObject({ok:false,error:"MEMORY_DOWNGRADE_GO_THROUGH_102"});
});

it("RL4 downgrade refuses to discard authority for a pending routine email", async () => {
  const f = fixture();
  const file = join(f.data, "messages.db");
  const db = new DatabaseSync(file);
  initializeMessageTables(db);
  migrateMemorySchema(db);
  db.exec("CREATE TABLE email_sends(send_id TEXT PRIMARY KEY, state TEXT NOT NULL, source_routine TEXT)");
  db.exec("INSERT INTO email_sends VALUES('fixture-send', 'prepared', 'fixture-routine')");
  db.close();
  const bytes = readFileSync(file);
  const args = ["memory-downgrade", "--data-dir", f.data, "--to", "15"];
  const refused = await run(args).catch(error => error);
  expect(refused.code, refused.stdout).toBe(1);
  expect(JSON.parse(refused.stderr)).toMatchObject({ ok: false, error: "DOWNGRADE_WORK_PENDING" });
  expect(readFileSync(file)).toEqual(bytes);

  const settled = new DatabaseSync(file);
  try { settled.exec("UPDATE email_sends SET state='sent'"); } finally { settled.close(); }
  expect(JSON.parse((await run(args)).stdout)).toMatchObject({ ok: true, memoryFormat: { to: 15 } });
  const downgraded = new DatabaseSync(file, { readOnly: true });
  try {
    expect(downgraded.prepare("SELECT * FROM email_sends").get()).toEqual({ send_id: "fixture-send", state: "sent" });
  } finally { downgraded.close(); }
});
