// SR12 lock part (MAIN-RULING n4:22120 (1), words ESCALATE-SEAN n4:22121 (A), pending Sean's yes): a data-folder lock Murage cannot
// read refuses to start on every platform, and the page says so truthfully. It used to open the generic "couldn't finish starting ...
// Choose Retry startup, or restore a backup" page, which promises two things that cannot help.
// Real path: a real unreadable lock record on a temp folder -> the actual acquireDesktopDataOwner body -> real acquireDataDirLease ->
// the actual showRecovery wiring of main.mjs with the real startupRecoveryReason -> real settleDesktopStartup; then the actual
// sentence expression of showDesktopRecovery for that reason, in all eight locales.
// BASE RED (709ded0b54): the page reason is STARTUP_FAILED (:44) and the sentence is the generic one.
// Node runner: included by package.json test:electron, not Vitest discovery.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireDataDirLease, dataDirLeasePaths, unreadableLockFile } from "./data-dir-lease.mjs";
import { resolveInstallationSelection } from "./installation-selection.mjs";
import { startupFailedSentence, startupRecoveryReason } from "./installation-recovery-controller.mjs";
import { settleDesktopStartup } from "./startup-settle.mjs";
import { updateRecoveryWords } from "./update-recovery-copy.mjs";

const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const between = (start, end) => {
  const first = source.indexOf(start), last = source.indexOf(end, first);
  assert.ok(first >= 0 && last > first, `actual main wiring exists: ${start}`);
  return source.slice(first, last);
};
const SENTENCE = "Murage can't read the lock on its data folder, so it can't tell whether another copy of Murage is using your data, and it won't start. Your data is kept as it is. Quit Murage everywhere this folder is used, restart this computer and open Murage again. If this page comes back, add .old to the name of the file {lock file}, don't delete it, and open Murage again. The details are in {log file}.";

test("an unreadable data-folder lock opens its own page with the true sentence, in every locale", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "lease-invalid-")), home = path.join(root, "home"), data = path.join(home, ".murage"), userData = path.join(root, "user-data");
  try {
    mkdirSync(data, { recursive: true }); mkdirSync(userData, { recursive: true });
    writeFileSync(dataDirLeasePaths(data).leasePath, "not a lock record");
    const acquire = new Function("app", "process", "fs", "path", "assertDesktopStartupActive", "dataDirLeasePaths", "resolveInstallationSelection", "acquireDataDirLease",
      `let desktopDataOwner = null, desktopDataDir, desktopRequestedDataDir, desktopSelectionActive;
      ${between("function acquireDesktopDataOwner() {", "/** Dev/test only")}
      return acquireDesktopDataOwner;`)({ isPackaged: true, getPath: name => name === "home" ? home : userData }, { env: { MURAGE_DATA_DIR: data } }, fs, path, () => {},
      dataDirLeasePaths, resolveInstallationSelection, acquireDataDirLease);
    const shown = [];
    const showRecovery = new Function("showDesktopRecovery", "startupRecoveryReason", `return ({ ${between("  showRecovery: error => ", "\n  showError:")} }).showRecovery;`)(
      reason => { shown.push(reason); }, startupRecoveryReason);
    await settleDesktopStartup(Promise.resolve().then(() => acquire()), { record: () => {}, cause: () => null, closedBackup: () => false, packaged: () => true,
      shutdownStarted: () => false, showRecovery, success: () => shown.push("started"), closeSplash: () => {}, automatic: () => {}, showError: () => shown.push("error-box"),
      cleanup: async () => {}, exit: () => {} });
    assert.deepEqual(shown, ["LEASE_INVALID"]);
    // The record is kept as it is (nothing renamed or deleted).
    const { leasePath, childLeasePath } = dataDirLeasePaths(data);
    assert.equal(readFileSync(leasePath, "utf8"), "not a lock record");
    // A record without reading rights opens the same page, and the page names the record that cannot be read.
    assert.equal(startupRecoveryReason("LEASE_UNREADABLE"), "LEASE_INVALID");
    assert.equal(unreadableLockFile(data), leasePath);
    writeFileSync(childLeasePath, "");
    assert.equal(unreadableLockFile(data), childLeasePath);
    // What the page says to do works: both renamed, the same start succeeds.
    for (const file of [childLeasePath, leasePath]) fs.renameSync(file, `${file}.old`);
    acquireDataDirLease(data).release();
  } finally { rmSync(root, { recursive: true, force: true }); }

  // The actual sentence expression of showDesktopRecovery, for that reason, not a copy of it.
  const reasonOf = new Function("descriptor", "reasonCode", "words", "path", "LOG_DIR", "captureFailure", "backupError", "recoveryStatus", "captureFailureSentence", "memoryUpgradeBlockedSentence", "memoryUpgradeBlocked", "app",
    // the unnamed-failure fallback (SE08) builds its sentence from the code and the log path, as main.mjs imports it
    "startupFailedSentence", "serverStartFailureCode", "unreadableLockFile", "desktopDataDir",
    `let startupFailure; ${between("  const reason = descriptor.updatePause ? [", "  const attempt = {};")} return reason;`);
  const lock = path.join(tmpdir(), ".fixture.lease"), logDir = path.join(tmpdir(), "fixture-logs"), log = path.join(logDir, "server.log");
  const sentence = locale => reasonOf({}, "LEASE_INVALID", updateRecoveryWords(locale), path, logDir, null, null, null, null, null, null, { getLocale: () => locale }, startupFailedSentence, null, () => lock, "");
  assert.equal(sentence("en"), SENTENCE.replace("{log file}", log).replace("{lock file}", lock));
  const generic = reasonOf({}, "STARTUP_FAILED", updateRecoveryWords("en"), path, logDir, null, null, null, null, null, null, { getLocale: () => "en" }, startupFailedSentence, null, () => lock, "");
  for (const locale of ["de", "es", "fr", "pt-br", "ja", "zh", "hi"]) {
    const words = sentence(locale);
    assert.ok(words.includes(log) && words.includes(lock) && !/[{}]/.test(words), locale);
    assert.notEqual(words, sentence("en"), locale);
    assert.notEqual(words, generic, locale);
  }
});
