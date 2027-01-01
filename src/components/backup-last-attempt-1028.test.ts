// @vitest-environment node
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Green means: the last attempt of any kind ended well, and that file is there now." Read end to end: the real desktop
// schedule host and coordinator over real files, the real closed-app trigger, and the page's own sentence and Health's.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { backupScheduleSchema, nextBackupOccurrence } from "../../shared/backup-schedule";
import { BackupCoordinator } from "../../server/backup-coordinator";
import { createBackupScheduleHost, forgetAttemptOfOlderVersion } from "../../electron/backup-schedule-host.mjs";
// @ts-expect-error the trigger is plain JavaScript without a declaration file
import { runClosedBackupTrigger } from "../../electron/backup-closed-trigger.mjs";
// @ts-expect-error the Backup mode window is plain JavaScript without a declaration file
import { openInstallationRecoveryWindow } from "../../electron/installation-recovery-window.mjs";
import { removeTempDirSync } from "../../server/testing/cleanup.ts";
import { backupHeadline, runNowError } from "./backups-section-ui";
import { readBackup } from "./health/health-backup";

const KEY = "# public key: age1" + "q".repeat(58) + "\nAGE-SECRET-KEY-1" + "A".repeat(60) + "\n";
const HOUR = 3_600_000, RECORD = "backup-last-attempt.json";
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) { chmodSync(path.join(root, "control"), 0o700); removeTempDirSync(root); } });

async function computer(schedule: Record<string, unknown> = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "murage-last-attempt-")));
  roots.push(root);
  const installation = path.join(root, "installation"), folder = path.join(root, "archives"), keyFile = path.join(root, "key.txt"), control = path.join(root, "control");
  for (const made of [installation, folder]) mkdirSync(made);
  writeFileSync(keyFile, KEY, { mode: 0o600 });
  let now = Date.parse("2026-09-13T08:00:00Z"), binding: string | undefined;
  const coordinator = () => new BackupCoordinator({ stateDirectory: control, now: () => now });
  /** A Murage that was just started: nothing is remembered but what is on disk. */
  const start = (over: Record<string, unknown> = {}) => createBackupScheduleHost({
    coordinator: coordinator(), installation: () => installation, now: () => now, supported: () => true,
    readProtected: async () => binding, writeProtected: async (_key: string, value: string) => { binding = value; },
    chooseDestination: async () => folder, chooseKey: async () => keyFile, confirmReferences: async () => true,
    assertUpgradeAllowed: async () => {}, assertClosedAllowed: async () => {}, assertClosedStartup: async () => {}, prepare: async () => async () => {}, cleanupIdle: async () => {}, relaunch: async () => {},
    capture: async (request: { output: string; readIdentity(): Promise<string> }) => {
      await request.readIdentity(); const bytes = Buffer.from("fictional encrypted archive");
      writeFileSync(request.output, bytes, { flag: "wx", mode: 0o600 });
      return { ok: true, operation: "backup-encrypted", path: request.output, sha256: createHash("sha256").update(bytes).digest("hex"), snapshotId: randomUUID(), coverage: { scope: "application-data", fullInstallation: false }, skipped: { count: 0, items: [], bots: {} } };
    }, ...over,
  });
  const first = start(), refs = (await first.selectReferences() as { refs: Record<string, string> }).refs;
  await first.configure(0, { enabled: true, timezone: "UTC", time: "02:00", catchupMs: 4 * HOUR, maxBytes: 1e8, maxDurationMs: 60_000, selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" }, preUpgrade: false, closedApp: true, installationRef: refs.installationRef, destinationRef: refs.destinationRef, recoveryRef: refs.recoveryRef, allowIdleRestart: true, allowClosedApp: true, ...schedule });
  first.stopPolling();
  for (let turn = 0; turn < 100 && first.isPreparing(); turn++) await new Promise((done) => setImmediate(done));
  const press = async (over: Record<string, unknown> = {}) => { const host = start(over); try { return await host.runNow(coordinator().status().revision); } finally { host.stopPolling(); } };
  return {
    root, folder, control, keyFile, start, coordinator, press, record: path.join(control, RECORD),
    time: (iso: string) => { now = Date.parse(iso); },
    /** Back up now, the restart, the backup, and the restart back. */
    backUp: async () => { await press(); await start().resumeOffline(); start().completeReturn(); },
    file: () => path.join(folder, `${coordinator().status().lastVerified!.jobId}.age`),
    /** What the Backups page and Health say after a start. */
    says: async (host = start()) => {
      vi.useFakeTimers({ toFake: ["Date"], now });
      const status = await host.status() as unknown as BackupScheduleStatus, head = backupHeadline(status, now), health = readBackup(status, now);
      vi.useRealTimers();
      return { green: head.tone === "ok", title: head.title, health: health?.state };
    },
    /** The system's own job, with Murage closed. */
    closedRun: (launch: () => Promise<unknown>, over: Record<string, unknown> = {}) => runClosedBackupTrigger({ descriptorPath: "/descriptor", platform: "darwin", readDescriptor: () => ({ version: 1, platform: "darwin", requestedRoot: "/data", userData: "/profile", installation: "/data", installationIdentity: "0".repeat(64), owner: { uid: 501 }, executable: "/app", triggerEntry: "/trigger", triggerSha256: "0".repeat(64) }) as never,
      validateBinding: (async () => {}) as never, validateRegistration: async () => true, createCoordinator: async () => coordinator(), launch, volumeProblem: () => null, ...over } as never),
  };
}
type Computer = Awaited<ReturnType<typeof computer>>;
const fine = async (schedule?: Record<string, unknown>) => { const c = await computer(schedule); c.time("2026-09-13T10:00:00Z"); await c.backUp(); c.time("2026-09-13T11:00:00Z"); return c; };
const notGreen = async (c: Computer) => { const said = await c.says(); expect(said.green, said.title).toBe(false); expect(said.health, said.title).toBe("look"); return said.title; };

describe("green needs the file, and the last attempt", () => {
  it("a backup that ended well is green, on both pages", async () => {
    const c = await fine();
    expect(await c.says()).toMatchObject({ green: true, health: "onTime" });
  });
  it("finding 1: the only backup file was deleted, moved or cut short", async () => {
    for (const harm of [(c: Computer) => rmSync(c.file()), (c: Computer) => renameSync(c.file(), path.join(c.root, "elsewhere.age")), (c: Computer) => truncateSync(c.file(), 3)]) {
      const c = await fine(); harm(c); await notGreen(c);
    }
  });
  it("finding 2: a refused press whose record could not be written is not forgotten by a restart", async () => {
    const c = await fine();
    chmodSync(c.control, 0o500);
    try { await expect(c.press({ prepare: async () => { throw Error("BACKUP_WORK_ACTIVE"); } })).rejects.toThrow(); } finally { chmodSync(c.control, 0o700); }
    await notGreen(c);
    // The next backup that ends well is green again.
    c.time("2026-09-13T12:00:00Z"); await c.backUp(); expect((await c.says()).green).toBe(true);
  });
  it("finding 3: the clock was set back, the backup failed and its message was cleared", async () => {
    const c = await fine();
    c.time("2026-09-13T09:00:00Z");
    await c.press(); await expect(c.start({ capture: async () => { throw Error("BACKUP_FOLDER_NOT_WRITABLE"); } }).resumeOffline()).rejects.toThrow();
    await c.start().clearReview(c.coordinator().status().revision);
    c.time("2026-09-13T11:30:00Z");
    await notGreen(c);
  });
  it("finding 4: the same closed-app failure again, after a good backup in between", async () => {
    const c = await computer();
    const fails = { volumeProblem: () => "volume-data" };
    c.time("2026-09-14T02:01:00Z");
    expect(await c.closedRun(async () => ({}), fails)).toEqual({ status: "unavailable" });
    c.time("2026-09-14T03:00:00Z"); await c.backUp(); expect((await c.says()).green).toBe(true);
    c.time("2026-09-15T02:01:00Z"); expect(await c.closedRun(async () => ({}), fails)).toEqual({ status: "unavailable" });
    c.time("2026-09-15T02:30:00Z"); await notGreen(c);
  });
});

describe("the one record", () => {
  const record = (c: Computer) => JSON.parse(readFileSync(c.record, "utf8")) as Record<string, unknown>;
  it("an attempt that can't be counted is refused with its own sentence, and nothing is started", async () => {
    const c = await fine(); let asked = 0;
    // A folder where the record should be: it can't be replaced.
    rmSync(c.record); mkdirSync(c.record);
    const refusal = await c.press({ prepare: async () => { asked++; return async () => {}; } }).then(() => null, (error: Error) => error);
    expect(runNowError(refusal)).toMatch(/^Murage couldn't write down that a backup starts, so it didn't start one\./);
    expect(asked).toBe(0); expect(c.coordinator().status().phase).toBe("returned");
    await notGreen(c);
    // A daily one is not started either.
    c.time("2026-09-14T02:01:00Z"); const host = c.start(); await host.tick(); expect(c.coordinator().status().phase).toBe("returned");
    expect((await host.status()).error).toBe("BACKUP_RECORD_UNWRITABLE");
  });
  it("is written before the first question of a press, and only counts up", async () => {
    const c = await fine(), before = record(c); let during: Record<string, unknown> = {};
    expect(before).toMatchObject({ state: "succeeded" });
    await expect(c.press({ supported: () => { during = record(c); return false; } })).rejects.toThrow("BACKUP_UNAVAILABLE");
    expect(during).toEqual({ version: 1, n: (before.n as number) + 1, state: "started" }); await notGreen(c);
    c.time("2026-09-13T12:00:00Z"); await c.backUp(); expect(record(c).n).toBeGreaterThan(during.n as number); expect((await c.says()).green).toBe(true);
  });
  it.each<[string, (c: Computer) => void]>([
    ["missing", (c) => rmSync(c.record)], ["empty", (c) => truncateSync(c.record)], ["damaged", (c) => writeFileSync(c.record, "{")],
    ["of a newer version", (c) => writeFileSync(c.record, JSON.stringify({ ...record(c), version: 2 }))], ["read-only", (c) => chmodSync(c.record, 0o400)],
    ["about another file", (c) => writeFileSync(c.record, JSON.stringify({ ...record(c), sha256: "0".repeat(64) }))],
  ])("%s: not green", async (_name, harm) => { const c = await fine(); harm(c); await notGreen(c); });
  it("one more press while the backup is on its way joins it, and its good end is green", async () => {
    const c = await fine(); c.time("2026-09-13T12:00:00Z"); await c.press();
    await expect(c.press()).rejects.toThrow("BACKUP_BUSY"); await notGreen(c);
    await c.start().resumeOffline(); c.start().completeReturn(); expect((await c.says()).green).toBe(true);
  });
  it("one more press while the first still prepares doesn't spoil the first one's good end", async () => {
    const c = await fine(); c.time("2026-09-13T12:00:00Z");
    let open = () => {}; const gate = new Promise<void>((done) => { open = done; }), host = c.start({ prepare: async () => { await gate; return async () => {}; } });
    const first = host.runNow(c.coordinator().status().revision);
    await expect(host.runNow(c.coordinator().status().revision)).rejects.toThrow("BACKUP_BUSY");
    open(); await first; host.stopPolling(); await c.start().resumeOffline(); c.start().completeReturn(); expect((await c.says()).green).toBe(true);
  });
  it("a press refused because the window prepares something else is counted too", async () => {
    const c = await fine(); await expect(c.start().runNow(c.coordinator().status().revision, true)).rejects.toThrow("BACKUP_UNAVAILABLE"); await notGreen(c);
  });
  it("a good end whose line was cut off is written again by the return", async () => {
    const c = await fine(); c.time("2026-09-13T12:00:00Z"); await c.press(); const started = readFileSync(c.record);
    await c.start().resumeOffline(); writeFileSync(c.record, started); await notGreen(c);
    c.start().completeReturn(); expect((await c.says()).green).toBe(true);
  });
  it("a backup that ends well after a newer attempt was counted does not speak for that one", async () => {
    const c = await fine(); c.time("2026-09-13T12:00:00Z"); await c.press();
    const newer = { version: 1, n: (record(c).n as number) + 1, state: "started" }; writeFileSync(c.record, JSON.stringify(newer), { mode: 0o600 });
    await c.start().resumeOffline(); c.start().completeReturn(); expect(record(c)).toEqual(newer); await notGreen(c);
  });
  it("the closed-app job is counted before it looks or launches, and a launch that dies leaves it open", async () => {
    const c = await fine(); c.time("2026-09-14T02:01:00Z"); let during: Record<string, unknown> = {};
    await c.closedRun(async () => { during = record(c); return { status: "needs-review", confirmed: false }; });
    expect(during).toMatchObject({ state: "started", closed: true }); expect(await notGreen(c)).toBe("The last backup due while Murage was closed did not run.");
  });
  it("a good closed-app run is green, and a look that finds nothing due leaves it green", async () => {
    const c = await fine(); c.time("2026-09-14T02:01:00Z");
    expect(await c.closedRun(async () => ({ ...(await c.start().runClosedDue()), confirmed: true }))).toEqual({ status: "verified" });
    expect((await c.says()).green).toBe(true); const good = record(c);
    c.time("2026-09-14T02:20:00Z"); expect(await c.closedRun(async () => { throw Error("not reached"); })).toEqual({ status: "not-due" });
    expect(record(c)).toEqual(good); expect((await c.says()).green).toBe(true);
  });
});

describe("a missed daily backup", () => {
  it("ends green at the next due time plus the time to catch up", async () => {
    const c = await computer(); c.time("2026-09-13T23:00:00Z"); await c.backUp();
    c.time("2026-09-14T06:00:00Z"); expect((await c.says()).green).toBe(true);
    c.time("2026-09-14T06:01:00Z"); expect(await notGreen(c)).toBe("A backup was due and has not been made yet.");
    c.time("2026-09-15T15:00:00Z"); await notGreen(c);
  });
});

describe("two days without a new backup", () => {
  it("daily backups off for three days, then on with a week to catch up: the old backup is not green again", async () => {
    const c = await fine(), schedule = c.coordinator().status().schedule;
    const set = async (over: Record<string, unknown>) => { const host = c.start(); await host.configure(c.coordinator().status().revision, { ...schedule, allowIdleRestart: true, allowClosedApp: true, ...over }); host.stopPolling(); };
    await set({ enabled: false });
    c.time("2026-09-16T11:00:00Z"); await set({ enabled: true, catchupMs: 168 * HOUR });
    expect(await notGreen(c)).toBe("No checked backup for 3 days.");
    c.time("2026-09-16T12:00:00Z"); await c.backUp(); expect((await c.says()).green).toBe(true);
  });
});

/** Backup mode's own page: the real window and controller over the wiring main.mjs gives them. */
function backupMode(c: Computer, over: Record<string, unknown> = {}) {
  const baseDir = path.join(__dirname, "../../electron"), source = readFileSync(path.join(baseDir, "main.mjs"), "utf8");
  const start = source.indexOf("function showDesktopRecovery(");
  const show = source.slice(start, source.indexOf("\nfunction ", start)).replace(/await import\([^\n]*\)\.href\)/, "await load()");
  const directory = path.join(c.root, "installation"), made = path.join(c.root, "by hand.age"), calls: string[] = [];
  let handler: (event: unknown, input: unknown) => Promise<{ error: string | null; result: unknown }> = async () => { throw Error("no window"); }, url = "";
  const contents = { mainFrame: { get url() { return url; } }, on() {}, setWindowOpenHandler() {} };
  class Window { webContents = contents; isDestroyed() { return false; } once() {} async loadFile(page: string) { url = pathToFileURL(page).href; } }
  runInNewContext(`${show}\nshowDesktopRecovery("BACKUP_REQUESTED");`, {
    openInstallationRecoveryWindow, BrowserWindow: Window, __dirname: baseDir,
    electronIpcMain: { handle: (_channel: string, given: typeof handler) => { handler = given; }, removeHandler() {} },
    app: { getPath: () => path.join(c.root, "user"), on() {} }, deferredStartup: { presented() {} }, closeStartupSplash() {}, readPersistedSkin: () => "light", updateRecoveryWords: () => ({}),
    recoveryWindow: null, recoveryActivateRegistered: false, backupScheduleHost: null, retainedSeparateDirectory: null,
    desktopRequestedDataDir: directory, desktopDataDir: directory, desktopDataOwner: true, desktopShutdownStarted: false,
    load: async () => ({ BackupCoordinator }), closedControlDirectory(from: string) { expect(from).toBe(directory); return c.control; }, slog() {},
    canRestoreSeparateInstallation: () => false, canSetAsideForeignLease: () => false, canCaptureSeparateInstallation: () => false,
    runSnapshotDesktopRecovery() {}, runSeparateDesktopRecovery() {}, runEncryptedSeparateDesktopRecovery() {},
    desktopBackupTool: { currentTool: over.encryptedAvailable ?? (() => true) }, requireDesktopBackupTool: async () => {},
    runDesktopRecovery: over.run ?? (async (operation: string) => { calls.push(operation); return { ok: true, operation, path: made }; }),
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: made }), showOpenDialog: async () => ({ canceled: false, filePaths: [c.keyFile] }), showMessageBox: async () => ({ response: 1 }), ...(over.dialog as object | undefined) },
  });
  return { calls, press: (action: string) => handler({ sender: contents, senderFrame: contents.mainFrame }, { action }) };
}
describe("Make a backup now, in Backup mode", () => {
  const SAID = "Murage can't tell whether a later backup failed.";
  it.each(["backup-encrypted", "backup"])("%s: it failed, and the older backup is not green until the next good one", async (action) => {
    const c = await fine(), page = backupMode(c, { run: async () => { throw Object.assign(Error("no"), { code: "BACKUP_DISK_FULL" }); } });
    expect((await page.press(action)).error).toBe("BACKUP_DISK_FULL");
    expect(await notGreen(c)).toBe(SAID);
    c.time("2026-09-13T12:00:00Z"); await c.backUp(); expect((await c.says()).green).toBe(true);
  });
  it("the green sign is gone before it starts, so a computer that dies in the middle is not green", async () => {
    const c = await fine(); let during: boolean | undefined;
    await backupMode(c, { run: async () => { during = (await c.says()).green; return { ok: true }; } }).press("backup-encrypted");
    expect(during).toBe(false);
  });
  it("it never got as far as starting: the key can't be used, or the backup tool is gone", async () => {
    for (const over of [{ dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: ["/no/key.txt"] }) } }, { encryptedAvailable: () => false }]) {
      const c = await fine(), page = backupMode(c, over); expect((await page.press("backup-encrypted")).error).toBeTruthy(); expect(page.calls).toEqual([]); expect(await notGreen(c)).toBe(SAID);
    }
  });
  it("one that is cancelled in a dialog is no attempt", async () => {
    for (const dialog of [{ showSaveDialog: async () => ({ canceled: true }) }, { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) }, { showMessageBox: async () => ({ response: 0 }) }]) {
      const c = await fine(), page = backupMode(c, { dialog }); expect((await page.press("backup-encrypted")).error).toBeNull(); expect(page.calls).toEqual([]); expect((await c.says()).green).toBe(true);
    }
  });
  it("a record that can't be reached doesn't stop the backup itself", async () => {
    const c = await fine(), page = backupMode(c); rmSync(c.record); mkdirSync(c.record);
    expect((await page.press("backup-encrypted")).error).toBeNull(); expect(page.calls).toEqual(["backup-encrypted"]); await notGreen(c);
  });
  it("every record it empties is a plain file of its own: what a link leads to keeps its contents", async () => {
    for (const link of [symlinkSync, linkSync]) {
      const c = await fine(), other = path.join(c.root, "other.json"); renameSync(c.record, other); link(other, c.record); const kept = readFileSync(other, "utf8");
      chmodSync(c.control, 0o500); try { await expect(c.press()).rejects.toThrow("BACKUP_RECORD_UNWRITABLE"); } finally { chmodSync(c.control, 0o700); }
      expect(readFileSync(other, "utf8")).toBe(kept); await notGreen(c);
      await backupMode(c).press("backup-encrypted"); expect(readFileSync(other, "utf8")).toBe(kept); await notGreen(c);
    }
  });
});

describe("the next daily time", () => {
  const next = (timezone: string, time: string, after: string) => { const at = nextBackupOccurrence(backupScheduleSchema.parse({ timezone, time, catchupMs: HOUR }), Date.parse(after)); return at === null ? null : new Date(at).toISOString(); };
  it("is the next one in the owner's time zone, once a day also where an hour is repeated or left out", () => {
    expect(next("Asia/Bangkok", "02:00", "2026-09-13T18:00:00Z")).toBe("2026-09-13T19:00:00.000Z");
    expect(next("Asia/Bangkok", "02:00", "2026-09-13T19:00:30Z")).toBe("2026-09-14T19:00:00.000Z");
    // 25 October 2026: 02:00 comes twice in Amsterdam (00:00Z and 01:00Z).
    expect(next("Europe/Amsterdam", "02:00", "2026-10-25T00:03:00Z")).toBe("2026-10-26T01:00:00.000Z");
    expect(next("Europe/Amsterdam", "02:00", "2026-10-24T23:50:00Z")).toBe("2026-10-25T00:00:00.000Z");
    // 28 March 2027: 02:30 doesn't exist there.
    expect(next("Europe/Amsterdam", "02:30", "2027-03-27T02:00:00Z")).toBe("2027-03-28T01:00:00.000Z");
  });
});

describe("to and from 1.0.26, which keeps no record", () => {
  it("its backup is said with its date and that it hasn't been checked, until the next one ends well", async () => {
    const c = await fine(); rmSync(c.record);
    expect(await notGreen(c)).toMatch(/^The last backup is from today at .* and hasn't been checked\.$/);
    c.time("2026-09-13T12:00:00Z"); await c.backUp(); expect((await c.says()).green).toBe(true);
  });
  it("a press it refused leaves no trace, so the record ends when a version without it was the last one started", async () => {
    const c = await fine(), userData = path.join(c.root, "profile"), started = path.join(userData, "last-started-version"); mkdirSync(userData);
    const start = (appVersion: string) => forgetAttemptOfOlderVersion(c.coordinator(), { userData, appVersion });
    start("1.0.28"); expect((await c.says()).green, "no version known").toBe(true);
    for (const same of ["1.0.28", "1.0.29", "damaged"]) { writeFileSync(started, `${same}\n`); start("1.0.29"); expect((await c.says()).green, same).toBe(true); }
    writeFileSync(started, "1.0.27\n"); start("1.0.27"); expect((await c.says()).green, "a test build that is not numbered yet").toBe(true);
    writeFileSync(started, "1.0.26\n"); start("1.0.28"); expect(await notGreen(c)).toContain("hasn't been checked");
    expect(readFileSync(path.join(__dirname, "../../electron/main.mjs"), "utf8")).toMatch(/const coordinator=new BackupCoordinator\(.*\n\s*forgetAttemptOfOlderVersion\(coordinator,\{userData:app\.getPath\("userData"\),appVersion:app\.getVersion\(\)\}\);/);
  });
  it("what it made, tried or cleared after a step back is not covered by the older record", async () => {
    for (const end of ["made", "failed and cleared"]) {
      const c = await fine(), kept = path.join(c.root, "kept.json"); copyFileSync(c.record, kept);
      c.time("2026-09-13T12:00:00Z"); await c.press();
      if (end === "made") { await c.start().resumeOffline(); c.start().completeReturn(); }
      else { await expect(c.start({ capture: async () => { throw Error("no"); } }).resumeOffline()).rejects.toThrow(); await c.start().clearReview(c.coordinator().status().revision); }
      copyFileSync(kept, c.record); expect(await notGreen(c), end).toContain("hasn't been checked");
    }
  });
});
