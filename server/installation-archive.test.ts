import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import { ZipFile } from "yazl";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { inspectInstallationArchive, portableArchivePath, writeInstallationArchive } from "./installation-archive.ts";
import { prepareInstallationRestore, RESTORE_UNRECOGNISED } from "./installation-restore-preparation.ts";
import { encodeRow, ensureThreadKey } from "./branch-index.ts";
import { openFixtureApproval, settleFixtureApproval } from "./testing/approval-card.ts";
import { initializeMessageTables } from "./message-tables.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "murage-archive-test-"));
  roots.push(parent);
  const data = join(parent, "installation");
  mkdirSync(data);
  writeFileSync(join(data, "config.json"), '{"profile":{"name":"Fixture owner"},"flux":{"apiKey":"archive-credential-canary"}}');
  writeFileSync(join(data, "bots.json"), '[{"id":"bot","threadId":"thread","name":"Fixture"}]');
  return { parent, data, archive: join(parent, "fixture.murage-backup.zip") };
}
afterEach(() => { for (const path of roots.splice(0)) removeTempDirSync(path); });

async function crafted(f: ReturnType<typeof fixture>, files: Array<{ path: string; text: string | Buffer; mode?: number }>, mutate?: (manifest: any) => void, zip64 = false, compress = false) {
  const manifest = {
    format: "murage.installation", version: 1, snapshotId: randomUUID(), createdAt: new Date().toISOString(), restorePolicy: "paused-review-required",
    files: files.map(file => ({ path: file.path, bytes: Buffer.byteLength(file.text), sha256: sha(file.text) })),
    omitted: [], missing: [], database: { status: "absent" },
  };
  mutate?.(manifest);
  const zip = new ZipFile();
  const output = pipeline(zip.outputStream as Readable, createWriteStream(f.archive));
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), "manifest.json", { compress: false });
  for (const file of files) zip.addBuffer(Buffer.from(file.text), `state/${file.path}`, { compress, mode: file.mode ?? 0o100600, forceZip64Format: zip64 });
  zip.end({ forceZip64Format: zip64, comment: "" });
  await output;
}

it.each([
  ["legacy approval", { held: null, approvalScope: null }, true],
  ["missing title", { title: null }, false],
  ["invalid choice", { options: [null] }, false],
  ["invalid hold", { held: false }, false],
  ["unknown scope", { approvalScope: "remote" }, false],
  ["nested null", { publish: { action: "publish", host: "netlify", url: "", siteName: null } }, false],
] as const)("restores a raw card only with valid fields (%s)", async (_, fields, valid) => {
  const f = fixture(), path = join(f.parent, "external.db");
  const db = new DatabaseSync(path);
  const card = { title: "Review", options: ["Allow", "Deny"], requestId: "ask", answered: "Allowed", ...fields };
  try {
    initializeMessageTables(db);
    db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,json) VALUES('t','m',1,'bot','options',?)")
      .run(JSON.stringify({ id: "m", at: 1, role: "bot", kind: "options", card }));
    db.exec("INSERT INTO thread_state VALUES('t','m')");
  } finally { db.close(); }
  const bytes = readFileSync(path);
  await crafted(f, [{ path: "messages.db", text: bytes }], manifest => {
    manifest.database = { status: "copied", messages: 1, threads: 1, bytes: bytes.length, sha256: sha(bytes) };
  });
  const result = await prepareInstallationRestore(f.archive, f.parent).catch(error => error.code as string);
  if (!valid) return expect(result).toBe("INVALID_RESTORE_MESSAGE");
  expect(typeof result === "string" ? result : "restored").toBe("restored");
  if (typeof result !== "string") {
    const restored = new DatabaseSync(join(result.stateDirectory, "messages.db"), { readOnly: true });
    try { expect(JSON.parse(String(restored.prepare("SELECT json FROM messages WHERE id='m'").get()?.json)).card).toMatchObject({ title: "Review", answered: "Allowed" }); }
    finally { restored.close(); }
  }
});

it("restores the recorded branch over an approval omitted by an older backup", async () => {
  const f = fixture(), path = join(f.parent, "external.db");
  const db = new DatabaseSync(path);
  try {
    initializeMessageTables(db);
    const key = ensureThreadKey(db, "t", () => false);
    const insert = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,json,seq) VALUES('t',?,?,'bot',?,?,?)");
    const add = (id: string, at: number, parentId: string | null, parent: number | null, approval = false) => {
      const row = { id, at, role: "bot", parentId, kind: approval ? "options" : "text" };
      const message = approval ? openFixtureApproval(db, "t", { ...row, card: { requestId: id, title: "Check", options: ["Allow", "Deny"], held: null, approvalScope: null } }) : row;
      const mrow = Number(insert.run(id, at, row.kind, JSON.stringify(message), at).lastInsertRowid);
      encodeRow(db, key, mrow, parent);
      if (approval) settleFixtureApproval(db, "t", id);
      return mrow;
    };
    const first = add("first", 1, null, null);
    const old = add("old", 2, "first", first, true);
    add("reply", 3, "old", old);
    const other = add("other", 4, "first", first);
    const unlisted = add("unlisted", 5, "other", other, true);
    add("unlinked", 6, "unlisted", unlisted);
    db.exec("INSERT INTO thread_state VALUES('t','reply'); DELETE FROM messages WHERE id IN ('old','unlisted')");
  } finally { db.close(); }
  const bytes = readFileSync(path);
  await crafted(f, [{ path: "messages.db", text: bytes }], manifest => {
    manifest.database = { status: "copied", messages: 4, threads: 1, bytes: bytes.length, sha256: sha(bytes) };
    manifest.skipped = [{ path: "messages.db/conversation t/message old", reason: "unreadable" }];
    manifest.skippedCount = 1;
  });
  const result = await prepareInstallationRestore(f.archive, f.parent);
  const restored = new DatabaseSync(join(result.stateDirectory, "messages.db"), { readOnly: true });
  try {
    const parent = restored.prepare("SELECT json_extract(json,'$.parentId') AS id FROM messages WHERE id=?");
    expect(parent.get("unlinked")?.id).toBe("unlisted");
    expect(parent.get("reply")?.id).toBe("first");
  } finally { restored.close(); }
});

it.each(["trigger", "counts", "cycle"])("rejects a hash-valid external database archive with invalid %s before restore publication", async kind => {
  const f = fixture(), path = join(f.parent, "external.db");
  const db = new DatabaseSync(path);
  try {
    initializeMessageTables(db);
    db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run("t", "m", 1, "user", "text", null, JSON.stringify({ id: "m", at: 1, role: "user", kind: "text", parentId: kind === "cycle" ? "m" : null }));
    db.exec("INSERT INTO thread_state VALUES('t','m')");
    if (kind === "trigger") db.exec("CREATE TRIGGER hostile AFTER UPDATE ON messages BEGIN UPDATE thread_state SET active_leaf_id=NULL WHERE thread_id='t'; END");
  } finally { db.close(); }
  const bytes = readFileSync(path);
  await crafted(f, [{ path: "messages.db", text: bytes }], manifest => {
    manifest.database = { status: "copied", messages: kind === "counts" ? 2 : 1, threads: 1, bytes: bytes.length, sha256: sha(bytes) };
  });
  const before = readFileSync(f.archive);
  await expect(prepareInstallationRestore(f.archive, f.parent)).rejects.toMatchObject({ code: kind === "trigger" ? "DATABASE_SCHEMA_UNSUPPORTED" : kind === "counts" ? "INVALID_DATABASE_MANIFEST" : "CYCLIC_MESSAGE_BRANCH" });
  expect(readFileSync(f.archive)).toEqual(before);
  expect(readFileSync(path)).toEqual(bytes);
  expect(readdirSync(f.parent).filter(name => name.startsWith(".murage-archive-inspection-"))).toEqual([]);
});

it.each(["malformed-parent", "cycle", "missing-head", "duplicate"])("rejects an external legacy transcript with %s", async kind => {
  const f = fixture();
  const message = { id: "m", at: 1, role: "user", kind: "text", parentId: kind === "cycle" ? "m" : kind === "malformed-parent" ? "not a message id" : null };
  await crafted(f, [{ path: "messages-thread.json", text: JSON.stringify({ messages: kind === "duplicate" ? [message, message] : [message], activeLeafId: kind === "missing-head" ? "missing" : "m" }) }]);
  await expect(prepareInstallationRestore(f.archive, f.parent)).rejects.toMatchObject({ code: kind === "cycle" ? "CYCLIC_MESSAGE_BRANCH" : kind === "malformed-parent" ? "INVALID_MESSAGE_PARENT" : kind === "missing-head" ? "INVALID_ACTIVE_BRANCH" : "INVALID_RESTORE_MESSAGE" });
});

it.each(["routines.json", "webhooks.json", "delegation-receipts.json"])("rejects malformed external %s even when archive hashes are valid", async path => {
  const f = fixture();
  const value = path === "routines.json" ? { version: 1, routines: [], runs: [], routineRequestReceipts: [{ requestId: "r", fingerprint: "b".repeat(64) }] }
    : path === "webhooks.json" ? { version: 1, webhooks: [], deliveries: [{ deliveryId: "not-a-key", runId: "r" }] }
    : [{ id: "r", status: "done" }];
  await crafted(f, [{ path, text: JSON.stringify(value) }]);
  const original = readFileSync(f.archive);
  await expect(prepareInstallationRestore(f.archive, f.parent)).rejects.toMatchObject({ code: "INVALID_INSTALLATION_RECORDS" });
  expect(readFileSync(f.archive)).toEqual(original);
});

// 1.0.6: a restore refuses only a name it writes itself (its review notes, its fresh connection
// profile, its quarantine folder), in any spelling, and nothing changes.
it.each(["restored-connections.json", "Restored-Connections.json", "restore-review.json", "recovery-quarantine/old/x.json"])("an external archive cannot place the restore's own record at %s", async path => {
  const f = fixture();
  await crafted(f, [{ path: "bots.json", text: "[]" }, { path, text: "injected-restore-record" }]);
  const original = readFileSync(f.archive);
  await expect(prepareInstallationRestore(f.archive, f.parent)).rejects.toMatchObject({ code: "RESERVED_RESTORE_COMPONENT" });
  expect(readFileSync(f.archive)).toEqual(original);
});

// Two spellings of one top-level folder are one folder on a case-insensitive disk: leaving the
// unknown spelling out would take the owner's files with it, so the restore stops and nothing changes.
it.each([["workspaces/bot/notes.md", "Workspaces/bot/secret.md"], ["workspaces/bot/notes.md", "WORKSPACES/other/x.md"]])("refuses an archive holding %s and %s, two spellings of one top-level name", async (first, second) => {
  const f = fixture();
  await crafted(f, [{ path: "bots.json", text: "[]" }, { path: first, text: "owner-notes" }, { path: second, text: "other-spelling" }]);
  const original = readFileSync(f.archive);
  await expect(prepareInstallationRestore(f.archive, f.parent)).rejects.toMatchObject({ code: "UNSAFE_ARCHIVE_PATH" });
  expect(readFileSync(f.archive)).toEqual(original);
  expect(readdirSync(f.parent).filter(name => name.startsWith(".murage-archive-inspection-"))).toEqual([]);
});

const walkFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walkFiles(join(dir, entry.name)) : [join(dir, entry.name)]);

// Device pairings and connection profiles from another computer are never installed, and they
// no longer stop the whole restore: each is left out and listed once.
it.each(["companion/devices.json", "companion", "connection-profiles/old/credentials.bin", "browser-extension/clients.json", "browser-extension/native-host/registration-chrome.json", "browser-extension", "bx-run/x.json"])("an external archive cannot install connection authority at %s, and the restore still completes", async path => {
  const f = fixture();
  await crafted(f, [{ path: "bots.json", text: "[]" }, { path, text: "injected-connection-authority" }]);
  const original = readFileSync(f.archive);
  const result = await prepareInstallationRestore(f.archive, f.parent);
  for (const file of walkFiles(result.stateDirectory)) expect(readFileSync(file).includes("injected-connection-authority"), file).toBe(false);
  expect(result.modifications.filter(item => item.component === path.split("/")[0])).toEqual([{ component: path.split("/")[0], action: RESTORE_UNRECOGNISED }]);
  expect(readFileSync(f.archive)).toEqual(original);
});

it("round trips a private installation archive without changing source or exporting configured credentials", async () => {
  const f = fixture();
  const original = readFileSync(join(f.data, "config.json"));
  const result = await writeInstallationArchive(f.data, f.archive);
  const inspected = await inspectInstallationArchive(f.archive, f.parent);
  expect(inspected.sha256).toBe(result.sha256);
  expect(inspected.manifest.format).toBe("murage.installation");
  expect(readFileSync(join(inspected.directory, "state", "config.json"), "utf8")).not.toContain("archive-credential-canary");
  expect(readFileSync(join(f.data, "config.json"))).toEqual(original);
  expect(result.manifest.omitted).toContainEqual({ path: "config.json/flux", reason: "Credential-bearing or unknown configuration excluded" });
});

it("supports ZIP64 metadata without requiring a giant in-memory fixture", async () => {
  const f = fixture();
  await crafted(f, [{ path: "attachments/file.txt", text: "ZIP64 receipt" }], undefined, true);
  const result = await inspectInstallationArchive(f.archive, f.parent);
  expect(readFileSync(join(result.directory, "state", "attachments/file.txt"), "utf8")).toBe("ZIP64 receipt");
});

it.each(["filesystem", "database"])("saves and inspects a ZIP when only Murage's temporary names would be too long for the %s", async limit => {
  const { installationRecoveryCommand: run } = await import("./installation-recovery-command.ts");
  const { parent, data } = fixture();
  const length = limit === "database" ? 520 : process.platform === "linux" ? 4076 : process.platform === "darwin" ? 1004 : 320;
  if (limit === "database") {
    const db = new DatabaseSync(join(data, "messages.db"));
    try { initializeMessageTables(db); } finally { db.close(); }
  }
  let folder = parent;
  while (folder.length < length) folder = join(folder, "d".repeat(Math.min(180, length - folder.length)));
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "save.zip");
  const saved = await run(["backup", "--data-dir", data, "--output", file]).catch(error => error.code);
  expect(saved).toMatchObject({ ok: true });
  expect(saved.sha256).toBe(sha(readFileSync(file)));
  expect(await run(["inspect", "--archive", file])).toMatchObject({ ok: true, sha256: saved.sha256 });
  expect(readdirSync(folder)).toEqual(["save.zip"]);
});

it("names an overlong ZIP destination before opening the installation", async () => {
  const { installationRecoveryCommand: run } = await import("./installation-recovery-command.ts");
  const { parent } = fixture();
  const file = join(parent, "d".repeat(256), "save.zip");
  await expect(run(["backup", "--data-dir", join(parent, "absent"), "--output", file]))
    .rejects.toMatchObject({ code: "BACKUP_PATH_TOO_LONG" });
});

it("refuses to replace a backup file that already exists", async () => {
  const f = fixture();
  writeFileSync(f.archive, "existing-backup-sentinel");
  await expect(writeInstallationArchive(f.data, f.archive)).rejects.toMatchObject({ code: "DESTINATION_EXISTS" });
  expect(readFileSync(f.archive, "utf8")).toBe("existing-backup-sentinel");
});

it("discards private records when the ZIP destination appears during capture", async () => {
  const f = fixture();
  const options = {
    maxFiles: 100,
    onProgress(step: string) {
      if (step === "ledger") writeFileSync(f.archive, "other file", { flag: "wx" });
    },
  };
  await expect(writeInstallationArchive(f.data, f.archive, options)).rejects.toMatchObject({ code: "DESTINATION_EXISTS" });
  expect(readFileSync(f.archive, "utf8")).toBe("other file");
  expect(readdirSync(f.parent).filter(name => name.startsWith(".murage-state-snapshot-"))).toEqual([]);
});

it.each(["duplicate", "case-collision", "file-parent"])("rejects %s paths before exposing a extracted stage", async kind => {
  const f = fixture();
  const second = kind === "duplicate" ? "a" : kind === "case-collision" ? "A" : "a/b";
  await crafted(f, [{ path: "a", text: "first" }, { path: second, text: "second" }]);
  await expect(inspectInstallationArchive(f.archive, f.parent)).rejects.toMatchObject({ code: "UNSAFE_ARCHIVE_PATH" });
  expect(readdirSync(f.parent).filter(name => name.startsWith(".murage-archive-inspection-"))).toEqual([]);
});

it("rejects raw ZIP traversal names even when local and central headers agree", async () => {
  const f = fixture();
  await crafted(f, [{ path: "evil/file", text: "do not escape" }]);
  const bytes = readFileSync(f.archive).toString("latin1").replaceAll("state/evil/file", "state/../x/file");
  writeFileSync(f.archive, Buffer.from(bytes, "latin1"));
  await expect(inspectInstallationArchive(f.archive, f.parent)).rejects.toThrow();
  expect(readdirSync(f.parent).filter(name => name.startsWith(".murage-archive-inspection-"))).toEqual([]);
});

it("rejects a symlink entry rather than writing or following it", async () => {
  const f = fixture();
  await crafted(f, [{ path: "link", text: "../../outside", mode: 0o120777 }]);
  await expect(inspectInstallationArchive(f.archive, f.parent)).rejects.toMatchObject({ code: "UNSAFE_ARCHIVE_ENTRY" });
});

it.each(["item", "env/owner-env.fixture"])("checks %s content against manifest hashes", async path => {
  const f = fixture();
  await crafted(f, [{ path, text: "correct" }], manifest => { manifest.files[0].sha256 = "0".repeat(64); });
  await expect(inspectInstallationArchive(f.archive, f.parent)).rejects.toMatchObject({ code: "ARCHIVE_HASH_MISMATCH" });
});

it("refuses byte and entry budgets before unbounded extraction", async () => {
  const f = fixture();
  await crafted(f, [{ path: "a", text: "123456789" }, { path: "b", text: "abc" }]);
  await expect(inspectInstallationArchive(f.archive, f.parent, { maxBytes: 5 })).rejects.toMatchObject({ code: "ARCHIVE_LIMIT_EXCEEDED" });
  await expect(inspectInstallationArchive(f.archive, f.parent, { maxFiles: 1 })).rejects.toMatchObject({ code: "ARCHIVE_LIMIT_EXCEEDED" });
});

it("rejects excessive expansion ratio even inside the total-byte budget", async () => {
  const f = fixture();
  await crafted(f, [{ path: "repetitive", text: "a".repeat(1024 * 1024) }], undefined, false, true);
  await expect(inspectInstallationArchive(f.archive, f.parent, { maxBytes: 2 * 1024 * 1024 })).rejects.toMatchObject({ code: "ARCHIVE_COMPRESSION_RATIO_EXCEEDED" });
});

it("rejects undeclared entries and missing declared files", async () => {
  const f = fixture();
  await crafted(f, [{ path: "a", text: "content" }], manifest => { manifest.files[0].path = "b"; });
  await expect(inspectInstallationArchive(f.archive, f.parent)).rejects.toMatchObject({ code: "UNDECLARED_ARCHIVE_ENTRY" });
});

it("refuses cancellation without leaving partial extraction directories", async () => {
  const f = fixture();
  await crafted(f, [{ path: "a", text: "content" }]);
  const controller = new AbortController();
  controller.abort();
  await expect(inspectInstallationArchive(f.archive, f.parent, { signal: controller.signal })).rejects.toMatchObject({ code: "SNAPSHOT_CANCELLED" });
  expect(readdirSync(f.parent).filter(name => name.startsWith(".murage-archive-inspection-"))).toEqual([]);
});

it.each(["../outside", "/root", "C:/data", "a\\b", "a//b", "a/./b", "a/../b", "NUL.txt", "a:stream", "a. "])("refuses unsafe portable path %s", path => {
  expect(portableArchivePath(path)).toBe(false);
});

// 1.0.6 (was A3, a refusal): state a backup never captures (script-access grants, credentials,
// provider keys, a kept login-shell environment, a VM home) is never installed, in any spelling,
// and never makes the whole restore fail. It is left out, listed once, and stays in the backup file.
it.each(["mcp-grants.json", "MCP-grants.json", "Mcp-Grants.JSON", "credentials.bin", "providers/key.json", "mcp-access.token", "env/owner-env.0123456789abcdef", "vm-home/x.json", "learning-local/b/l.json"])("leaves out %s, which a backup never captures, and the restore still completes", async path => {
  const f = fixture();
  await crafted(f, [{ path: "bots.json", text: "[]" }, { path, text: "{\"planted\":\"never-restored-canary\"}" }]);
  const original = readFileSync(f.archive);
  const result = await prepareInstallationRestore(f.archive, f.parent);
  const top = path.split("/")[0]!;
  expect(readdirSync(result.stateDirectory).map(name => name.toLowerCase())).not.toContain(top.toLowerCase());
  expect(readdirSync(result.stateDirectory)).toContain("bots.json");
  for (const file of walkFiles(result.stateDirectory)) expect(readFileSync(file).includes("never-restored-canary"), file).toBe(false);
  expect(result.modifications.filter(item => item.component === top)).toEqual([{ component: top, action: RESTORE_UNRECOGNISED }]);
  expect(readFileSync(f.archive)).toEqual(original);
});

it.each([
  ["plan-restore", "env"],
  ["plan-restore", "ENV"],
  ["restore", "env"],
  ["restore", "ENV"],
])("%s leaves no staged %s cache after an interrupted ZIP extraction", async (command, envName) => {
  const f = fixture();
  await crafted(f, [
    { path: `${envName}/owner-env.fixture`, text: '{"SHELL":"fixture"}' },
    { path: "bots.json", text: "[]" },
  ]);
  const archive = readFileSync(f.archive);
  const target = join(f.parent, "restored");
  const args = [command, "--archive", f.archive];
  if (command === "restore") args.push("--data-dir", target, "--target", "new", "--sha256", sha(archive));
  // Stop after opening the next real ZIP entry, before preparation can prune anything.
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    const open = fs.openSync;
    fs.openSync = (path, ...args) => {
      const fd = open(path, ...args);
      if (typeof path === "string" && path.includes(".murage-archive-inspection-") &&
          path.endsWith(join("state", "bots.json"))) process.exit(71);
      return fd;
    };
    syncBuiltinESMExports();
    const { installationRecoveryCommand } = await import(${JSON.stringify(new URL("./installation-recovery-command.ts", import.meta.url).href)});
    await installationRecoveryCommand(${JSON.stringify(args)});
  `], {
    encoding: "utf8", timeout: 15_000, windowsHide: true,
    env: { ...process.env, TMPDIR: f.parent, TMP: f.parent, TEMP: f.parent, MURAGE_DATA_DIR: join(f.parent, "child-private") },
  });
  expect(child.status, child.stderr).toBe(71);
  const parent = command === "plan-restore"
    ? join(f.parent, readdirSync(f.parent).find(name => name.startsWith("murage-restore-plan-command-"))!)
    : f.parent;
  const stage = readdirSync(parent).find(name => name.startsWith(".murage-archive-inspection-"))!;
  const entries = readdirSync(join(parent, stage, "state"));
  expect(entries).toContain("bots.json");
  expect(entries, `${command} wrote the archived ${envName} cache`).not.toContain(envName);
  expect(readdirSync(f.parent)).not.toContain("restored");
  expect(readFileSync(f.archive)).toEqual(archive);
}, 20_000);

it.each([
  ["record", '["config.json",0]\n',1,"UNSAFE_ARCHIVE_PATH"],
  ["traversal", '["workspaces/../bad",0]\n',1,"UNSAFE_ARCHIVE_PATH"],
  ["duplicate", '["workspaces/a",0]\n["workspaces/A",0]\n',2,"UNSAFE_ARCHIVE_PATH"],
  ["ancestor", '["workspaces/a/b",0]\n["workspaces/a",0]\n',2,"UNSAFE_ARCHIVE_PATH"],
  ["truncated", '["workspaces/a",2]\nx',1,"ARCHIVE_SIZE_MISMATCH"],
  ["extra", '["workspaces/a",0]\n["workspaces/b",0]\n',1,"ARCHIVE_LIMIT_EXCEEDED"],
  ["missing", '["workspaces/a",0]\n',2,"ARCHIVE_SIZE_MISMATCH"],
] as const)("refuses a hash-valid streamed project with a %s entry",async (_kind,text,count,code)=>{
  const f=fixture();
  await crafted(f,[{path:".murage-owner-files",text}],manifest=>{manifest.packedFiles=count;});
  await expect(inspectInstallationArchive(f.archive,f.parent,{extract:false})).rejects.toMatchObject({code});
});
