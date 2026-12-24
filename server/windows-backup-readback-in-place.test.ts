import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTempDirSync } from "./testing/cleanup.ts";
const mocks = vi.hoisted(() => ({ transport: vi.fn(), resources: vi.fn(), verify: vi.fn(), spawn: vi.fn() }));
vi.mock("./installation-windows-backup-transport.ts", () => ({ runWindowsBackupTransport: mocks.transport }));
vi.mock("./windows-backup-resources.ts", () => ({ createWindowsBackupResourceResolver: mocks.resources }));
// The work folder's owner-only ACL is Windows tooling (icacls, Get-Acl); the
// source fixture records the call instead (D4, backup-local-work.ts).
vi.mock("../electron/backup-windows-acl.mjs", () => ({ currentUserSid: () => "S-1-12-1-1-2-3-1001", readAcl: () => ({ owner: "S-1-12-1-1-2-3-1001", protected: true, rules: [{ allow: true, sid: "S-1-12-1-1-2-3-1001", mask: 0x1f01ff, inherited: false }] }), aclIsOwnerOnly: () => true, restrictToOwner: () => {} }));
// Simulated Windows uses the same options seam as procs-owned-windows.test.ts.
vi.mock("../shared/win-hide-child-process.mjs", () => ({ withHideInherit: <T,>(options: T) => options }));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), spawn: mocks.spawn }));
// ASTRA b06027e1bd High (SP04 scope): a Windows backup's readback decrypts the file the helper just wrote in its own pinned
// folder; the restore-source copy (a second full-size file beside the data folder) is for a picked restore source only.
// NTFS folds case and the product case-folds its canonical paths (data-dir-lease.mjs), so on a case-sensitive host every
// folder the product makes with mkdtemp is made lower-case here; the rest of the backup path is the real one, as in
// installation-windows-backup-operations.test.ts (the helper transport and age are the stubs that file uses).
vi.mock("node:fs", async original => {
  const real = await original<typeof import("node:fs")>();
  const mkdtempSync = ((prefix: string, options?: unknown) => {
    const made = real.mkdtempSync(prefix, options as never) as string;
    if (sep === "\\") return made;
    const lower = join(dirname(made), made.slice(dirname(made).length + 1).toLowerCase());
    if (lower !== made) real.renameSync(made, lower);
    return lower;
  }) as typeof real.mkdtempSync;
  return { ...real, mkdtempSync, default: { ...real, mkdtempSync } };
});
import * as encryption from "./installation-backup-encryption.ts";
import { writeEncryptedInstallationBackup } from "./installation-encrypted-backup.ts";
import { InstallationSnapshotError } from "./installation-database-snapshot.ts";
import { initializeMessageTables } from "./message-tables.ts";
import { initializeImageOperations } from "./image-operations-schema.ts";
import { migrateMemorySchema } from "./memory/schema.ts";
import type { WindowsBackupContext, WindowsBackupDependencies, WindowsBackupRequest } from "./installation-windows-backup-transport.ts";

const descriptors = Object.fromEntries(["platform", "arch", "execPath"].map(key => [key, Object.getOwnPropertyDescriptor(process, key)!]));
const helper = "C:\\Installed\\resources\\backup-tools\\x64\\murage-backup-age.exe", age = "C:\\Installed\\resources\\backup-tools\\x64\\age.exe";
const options = { ageExecutable: age, identity: `AGE-SECRET-KEY-1${"A".repeat(58)}\n`, recipient: `age1${"a".repeat(50)}`,
  selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" } as const };
const darwin = process.platform === "darwin"; // read before the rows say win32
const roots: string[] = [], privateRoots: string[] = [], events: string[] = [];
let target: string | undefined, failDecrypt = false;
function fixture() {
  // under the nearest all-lower-case ancestor of the worker's temp folder (the product case-folds the whole canonical path)
  // (a Mac's temp folder ends in T, and what lies above it is not temp: the clean-up guard rightly refuses that; /tmp is)
  let parent = realpathSync.native(darwin ? "/tmp" : tmpdir());
  while (sep === "/" && parent !== parent.toLowerCase()) parent = dirname(parent);
  const root = mkdtempSync(join(parent, "murage-win-operation-"));
  roots.push(root);
  const data = join(root, "installation"); mkdirSync(data);
  writeFileSync(join(data, "config.json"), JSON.stringify({ profile: { name: "Fixture" }, instances: { fixture: { driver: "fuigoAgent", enabled: true, config: { apiKey: "FAKE-PRIVATE-CANARY" } } } }));
  writeFileSync(join(data, "bots.json"), JSON.stringify([{ id: "bot", threadId: "thread", name: "Fixture", autoApprove: true, resumeCursors: { fixture: "synthetic" } }]));
  writeFileSync(join(data, "groups.json"), "[]"); writeFileSync(join(data, "startup-background.json"), JSON.stringify({ keepRunning: true, startAtLogin: true }));
  mkdirSync(join(data, "workspaces")); writeFileSync(join(data, "workspaces", "report.md"), "synthetic saved output");
  const db = new DatabaseSync(join(data, "messages.db"));
  try { initializeMessageTables(db); initializeImageOperations(db); migrateMemorySchema(db, "active"); } finally { db.close(); }
  return { root, data, archive: join(root, "backup.age") };
}
async function fakeTransport(request: WindowsBackupRequest<unknown>, dependencies: WindowsBackupDependencies) {
  await dependencies.verifyHelper(); const controller = new AbortController();
  const directory = join(request.parentDirectory, `.murage-backup-${randomUUID()}`); mkdirSync(directory, { mode: 0o700 }); privateRoots.push(directory); events.push(`${request.operation}:prepared`);
  const context: WindowsBackupContext = { directory, sourceIdentity: { volumeSerial: "1", fileId: "a".repeat(32) }, sourceBytes: 1, stageIdentity: { volumeSerial: "1", fileId: "b".repeat(32) }, signal: controller.signal };
  try {
    if (request.operation === "decrypt") {
      context.plaintext = join(directory, "authenticated.zip"); copyFileSync(request.ciphertext!, context.plaintext);
      if (failDecrypt) throw new InstallationSnapshotError("AGE_PROCESS_FAILED");
      events.push("decrypt:authenticated");
    }
    const validated = await request.validate(context);
    if (request.operation === "decrypt") expect(validated.ciphertextSha256).toBe(createHash("sha256").update(readFileSync(request.ciphertext!)).digest("hex"));
    if (request.operation === "private-stage" && target) expect(existsSync(target)).toBe(false);
    events.push(`${request.operation}:released`);
    return { value: validated.value, directory, plaintext: context.plaintext, ciphertextSha256: validated.ciphertextSha256, helperClosed: true, guardsClosed: true };
  } catch (error) { controller.abort(); throw Object.assign(error as Error, { retainedDirectory: directory }); }
}
beforeEach(() => {
  for (const [key, value] of Object.entries({ platform: "win32", arch: "x64", execPath: "C:\\Installed\\Murage.exe" })) Object.defineProperty(process, key, { ...descriptors[key], value });
  privateRoots.length = 0; events.length = 0; target = undefined; failDecrypt = false;
  mocks.verify.mockReset().mockResolvedValue({ executable: helper }); mocks.resources.mockReset().mockReturnValue(mocks.verify); mocks.transport.mockReset().mockImplementation(fakeTransport);
  mocks.spawn.mockReset().mockImplementation(() => { throw new Error("No native process in Windows source fixture"); });
  vi.spyOn(encryption, "encryptBackupStream").mockImplementation(async (_exe, _recipient, input, output) => {
    const chunks: Buffer[] = []; for await (const chunk of input) chunks.push(Buffer.from(chunk));
    writeFileSync(output, Buffer.concat(chunks), { flag: "wx", mode: 0o600 }); events.push("encrypt:closed");
  });
});
afterEach(() => {
  vi.restoreAllMocks(); for (const [key, descriptor] of Object.entries(descriptors)) Object.defineProperty(process, key, descriptor);
  for (const root of roots.splice(0)) removeTempDirSync(root);
});

it("a Windows backup's readback decrypts the helper's own file in place: no restore-source copy beside the data folder", async () => {
  const f = fixture(); target = f.archive;
  const decrypts: string[] = [], made: string[] = [];
  const transport = mocks.transport.getMockImplementation()!;
  mocks.transport.mockImplementation(async (request: WindowsBackupRequest<unknown>, dependencies: WindowsBackupDependencies) => {
    if (request.operation === "decrypt") { decrypts.push(request.ciphertext!); made.push(...readdirSync(request.parentDirectory).filter(name => name.startsWith(".murage-restore-source-"))); }
    return transport(request, dependencies);
  });
  const result = await writeEncryptedInstallationBackup(f.data, f.archive, options);
  expect(result.path).toBe(f.archive.toLowerCase());
  expect(decrypts).toHaveLength(1);
  expect(made, "the readback makes no second full-size copy of the new backup").toEqual([]);
  expect(basename(dirname(decrypts[0]!)).startsWith(".murage-backup-"), "the readback decrypts the file in the helper's own folder").toBe(true);
});
