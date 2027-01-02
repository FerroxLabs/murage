import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation, rollbackInstallationRestore } from "./installation-restore.ts";
import { restoreEncryptedInstallationNew, writeEncryptedInstallationBackup } from "./installation-encrypted-backup.ts";
import { backupFixture, rawAgeHost, testAgeKeys } from "./testing/backup-fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const roots: string[] = [];
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const rename = fs.renameSync, remove = fs.rmSync;
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  fs.renameSync = rename; fs.rmSync = remove;
  syncBuiltinESMExports();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) removeTempDirSync(root);
});

// Only the kernel refusal and the wait are simulated. The real directory switch, journal and Undo run on disk.
function hold(matches: (from: string, to: string) => boolean, releaseAt: number, code: string) {
  const state = { attempts: 0, waited: 0 };
  Object.defineProperty(process, "platform", { get: () => /renameWithRetry|isWindowsRenameBusy/.test(new Error().stack!) ? "win32" : platform.value });
  const wait = Atomics.wait;
  vi.spyOn(Atomics, "wait").mockImplementation((array, index, value, ms) => {
    if (!new Error().stack?.includes("renameWithRetry")) return Reflect.apply(wait, Atomics, [array, index, value, ms]);
    state.waited += ms!;
    return "timed-out";
  });
  fs.renameSync = (from, to) => {
    if (matches(String(from), String(to))) {
      state.attempts++;
      if (state.waited < releaseAt) throw Object.assign(new Error("held"), { code });
    }
    rename(from, to);
  };
  syncBuiltinESMExports();
  return state;
}

async function setup() {
  const f = backupFixture(); roots.push(f.parent); f.db.close();
  const target = join(f.parent, "target"), archive = join(f.parent, "copy.zip");
  fs.mkdirSync(target);
  fs.writeFileSync(join(target, "original.txt"), "original data");
  const { sha256 } = await writeInstallationArchive(f.data, archive);
  return { target, archive, sha256 };
}

it.each([
  ["candidate", "EPERM"], ["previous", "EACCES"], ["install", "EBUSY"], ["retained", "EPERM"], ["return", "EACCES"],
])("finishes a Windows folder move held for 350 ms at %s", async (step, code) => {
  const { target, archive, sha256 } = await setup();
  const held = hold((from, to) => step === "install" ? from.endsWith(".candidate")
    : step === "return" ? from.endsWith(".previous") : to.endsWith("." + step), 350, code);
  const result = await restoreInstallation(target, archive, sha256).catch(error => error);
  expect(result.status).toBe("restored-review-required");
  expect(fs.readFileSync(join(target, "workspaces", "report.md"), "utf8")).toBe("# Saved output\n");
  expect(fs.readFileSync(join(result.previousDataDir, "original.txt"), "utf8")).toBe("original data");
  expect(() => rollbackInstallationRestore(target)).not.toThrow();
  expect(fs.readFileSync(join(target, "original.txt"), "utf8")).toBe("original data");
  expect(held.attempts).toBeGreaterThan(1);
});

it.each(["candidate", "previous", "install"])("stops a persistent Windows hold at %s with the original intact", async step => {
  const { target, archive, sha256 } = await setup();
  const held = hold((from, to) => step === "install" ? from.endsWith(".candidate") : to.endsWith("." + step), Infinity, "EBUSY");
  const error = await restoreInstallation(target, archive, sha256).catch(error => error);
  expect(error.code).toBe(step === "candidate" ? "RESTORE_FOLDER_BUSY" : "RESTORE_FOLDER_BUSY_UNDO");
  expect(error.cause.code).toBe("EBUSY");
  expect(held.waited).toBe(2000);
  const parent = join(target, "..");
  const original = step === "install" ? join(parent, fs.readdirSync(parent).find(name => name.endsWith(".previous"))!) : target;
  expect(fs.readFileSync(join(original, "original.txt"), "utf8")).toBe("original data");
  if (step !== "candidate") expect(rollbackInstallationRestore(target).status).toBe("rolled-back");
  expect(fs.readFileSync(join(target, "original.txt"), "utf8")).toBe("original data");
});

if (rawAgeHost) it("retries the encrypted recovery folder and restores the saved settings view", async () => {
  const f = backupFixture(); roots.push(f.parent); f.db.close();
  const file = join(f.data, "config.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), settingsDefaultMode: "simple" }));
  const keys = testAgeKeys(), target = join(f.parent, "new");
  const copy = await writeEncryptedInstallationBackup(f.data, join(f.parent, "copy.age"), { ...keys,
    selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" } });
  const held = hold((from, to) => basename(from) === "state" && to.endsWith(".candidate"), 350, "EBUSY");
  const result = await restoreEncryptedInstallationNew(target, copy.path, copy.sha256, keys).catch(error => error);
  expect(result.status).toBe("restored-review-required");
  expect(held.attempts).toBeGreaterThan(1);
  expect(JSON.parse(fs.readFileSync(join(target, "config.json"), "utf8")).settingsDefaultMode).toBe("simple");
});

it("does not replace a destination that appears while waiting", async () => {
  const { target, archive, sha256 } = await setup();
  let blocker = "";
  hold((from, to) => {
    if (!from.endsWith(".candidate") || blocker) return false;
    fs.mkdirSync(to);
    blocker = to;
    return true;
  }, Infinity, "EBUSY");
  const result = await restoreInstallation(target, archive, sha256).catch(error => error);
  expect(result.code).toBe("RESTORE_PATH_ALREADY_EXISTS");
  expect(fs.readdirSync(blocker)).toEqual([]);
  fs.rmdirSync(blocker);
  expect(rollbackInstallationRestore(target).status).toBe("rolled-back");
  expect(fs.readFileSync(join(target, "original.txt"), "utf8")).toBe("original data");
});

it("keeps the busy explanation if Windows also blocks working folder cleanup", async () => {
  const { target, archive, sha256 } = await setup();
  fs.rmSync = (path, options) => {
    if (held.attempts && String(path).includes(".murage-archive-inspection-")) throw Object.assign(new Error("held"), { code: "EBUSY" });
    remove(path, options);
  };
  const held = hold((_, to) => to.endsWith(".candidate"), Infinity, "EBUSY");
  const error = await restoreInstallation(target, archive, sha256).catch(error => error);
  expect(error.code).toBe("RESTORE_FOLDER_BUSY");
  expect(error.retainedDirectory).toContain(".murage-archive-inspection-");
  expect(fs.readFileSync(join(target, "original.txt"), "utf8")).toBe("original data");
});
