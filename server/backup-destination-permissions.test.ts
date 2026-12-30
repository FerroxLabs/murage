import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { writeEncryptedInstallationBackup } from "./installation-encrypted-backup.ts";
import { InstallationSnapshotError } from "./installation-snapshot-error.ts";
import { captureFailureSentence, describeCaptureError } from "../shared/backup-capture-failure.mjs";
import { removeTempDirSync } from "./testing/cleanup.ts";

const failure = vi.hoisted(() => ({ code: "EACCES", operation: "mkdir" }));
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, mkdtempSync: (...args: Parameters<typeof fs.mkdtempSync>) => {
    if (failure.operation === "mkdir" && String(args[0]).includes(".murage-encrypted-write-"))
      throw Object.assign(new Error("injected destination permissions"), { code: failure.code });
    return fs.mkdtempSync(...args);
  }, lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
    if (failure.operation === "stat" && String(args[0]).endsWith("backup.age"))
      throw Object.assign(new Error("injected destination permissions"), { code: failure.code });
    return fs.lstatSync(...args);
  } };
});

// Windows creates its private stage through the native transport rather than
// fs.mkdtempSync. Inject the same kernel error at that boundary on Windows.
vi.mock("./installation-backup-encryption.ts", async importOriginal => {
  const actual = await importOriginal<typeof import("./installation-backup-encryption.ts")>();
  return { ...actual, resolveWindowsBackupRuntime: async () => ({ verifyHelper: async () => {} }) };
});
vi.mock("./installation-windows-backup-transport.ts", async importOriginal => {
  const actual = await importOriginal<typeof import("./installation-windows-backup-transport.ts")>();
  return { ...actual, runWindowsBackupTransport: async ({ parentDirectory }: { parentDirectory: string }) => {
    if (failure.operation === "prepare") throw Object.assign(new InstallationSnapshotError("AGE_PROCESS_FAILED"), {
      toolDiagnostic: { tool: "murage-backup-age", toolStep: "prepare", exitCode: 72 }, helperClosed: true,
      retainedDirectory: join(parentDirectory, `.murage-backup-${randomUUID()}`),
    });
    throw Object.assign(new Error("injected destination permissions"), { code: failure.code }); } };
});

for (const code of ["EACCES", "EPERM", "EROFS"])
  for (const operation of ["mkdir", "stat"])
  it(`names ${code} during destination ${operation}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "murage-readonly-backup-"));
    try {
      const data = join(root, "data"), destination = join(root, "backups");
      mkdirSync(data); mkdirSync(destination); failure.code = code; failure.operation = operation;
      await expect(writeEncryptedInstallationBackup(data, join(destination, "backup.age"), {
        ageExecutable: "unused", identity: "unused", recipient: "unused",
        selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" },
      })).rejects.toMatchObject({ code: "BACKUP_FOLDER_NOT_WRITABLE", captureStep: "private-stage" });
      expect(captureFailureSentence({ stage: "capture", code: "BACKUP_FOLDER_NOT_WRITABLE" }))
        .toBe("The last backup stopped while copying your workspace. Murage can't write a file the backup needs. Choose a backup folder you can write to, or fix the permissions on that folder and on the folder that holds Murage's data.");
    } finally { removeTempDirSync(root); }
  });

it.each([["short", "BACKUP_FOLDER_UNUSABLE"], ["deep", "BACKUP_FOLDER_TOO_LONG"]])("names a refused %s Windows backup folder", async (depth, code) => {
  const root = mkdtempSync(join(tmpdir(), "murage-depth-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    const data = join(root, "data"), folder = depth === "deep" ? join(root, "a".repeat(140), "b".repeat(140)) : join(root, "backups");
    mkdirSync(data); mkdirSync(folder, { recursive: true });
    const output = join(folder, "backup.age");
    failure.operation = "prepare";
    // Only the writer selects the Windows branch. Keep the host filesystem's real case and lease rules.
    Object.defineProperty(process, "platform", { get: () => new Error().stack?.split("\n")[2]?.includes("writeEncryptedInstallationBackup") ? "win32" : platform.value });
    const caught = await writeEncryptedInstallationBackup(data, output, {
      ageExecutable: "unused", identity: "unused", recipient: "unused",
      selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" },
    }).catch(error => error);
    expect(describeCaptureError(caught)).toMatchObject({ step: "private-stage", toolStep: "prepare", exitCode: 72 });
    expect(caught.code).toBe(code);
    if (depth === "deep") expect(captureFailureSentence({ stage: "capture", code: caught.code })).toMatch(/folder.*too long.*shorter/i);
    expect(existsSync(output)).toBe(false);
  } finally { Object.defineProperty(process, "platform", platform); removeTempDirSync(root); }
});
