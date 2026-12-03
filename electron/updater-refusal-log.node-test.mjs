// 1.0.23 queuedsend (MAIN-RULING updater diag): when "Restart to update" is refused before anything stops (the work-in-progress
// probe of /api/bots timed out, or the pre-upgrade backup check refused), the reason code and message are written to updater.log
// through the updater's own logger, and the card keeps its plain message.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { safeWipe } from "../server/testing/safe-wipe.mjs";
import vm from "node:vm";

import { prepareBackedUpInstall, resumeBackedUpInstall } from "./preupgrade-continuation.mjs";
import { captureUpdateCandidate } from "./updater-candidate.mjs";
import { createUpdaterCoordinator } from "./updater-coordinator.mjs";
import { prepareUpdaterRestart } from "./updater-restart.mjs";

function harness(beforeInstall) {
  const updater = new EventEmitter();
  updater.on("error", () => {});
  const lines = [];
  updater.logger = { warn: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)), info: () => {}, debug: () => {} };
  updater.downloadUpdate = () => { updater.emit("update-downloaded", { version: "2.0.0" }); return Promise.resolve(["/tmp/Murage-2.0.0-amd64.deb"]); };
  let installs = 0;
  updater.quitAndInstall = () => installs++;
  let state = { status: "idle" };
  const coordinator = createUpdaterCoordinator(updater, (patch) => { state = { ...state, ...patch }; }, { beforeInstall });
  return { coordinator, lines, state: () => state, installs: () => installs };
}

test("the work-in-progress probe timing out is logged with its reason code, the card stays plain", async (t) => {
  // a real /api/bots that never answers, probed with the same bounded fetch the desktop uses
  const server = createServer(() => { /* never answers */ });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = server.address().port;
  const h = harness(() => prepareUpdaterRestart({
    environment: {}, isClosing: () => false, isCleanedUp: () => false, cleanup: async () => {},
    readActivity: async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/bots?messages=0`, { signal: AbortSignal.timeout(150), redirect: "error" });
      return response.json();
    },
  }));
  await h.coordinator.download();
  await h.coordinator.install();
  assert.equal(h.installs(), 0);
  assert.equal(h.state().status, "error");
  assert.equal(h.state().message, "Could not check current work. Try again before restarting to update.");
  const line = h.lines.find((entry) => entry.includes("restart to update refused before it started"));
  assert.ok(line, `no refusal line in updater.log: ${JSON.stringify(h.lines)}`);
  assert.match(line, /code=UPDATER_ACTIVITY_TIMEOUT/);
  assert.match(line, /message=Could not check current work/);
  assert.doesNotMatch(String(h.state().message), /code=|UPDATER_|cause=/);
});

test("the pre-upgrade backup check refusing is logged with its reason, the card stays plain", async () => {
  // shaped as the production backup host refuses (electron/backup-schedule-host.mjs): an Error whose message is the code, no .code
  const h = harness((candidate) => prepareBackedUpInstall(candidate, {
    backup: { requestUpgrade: async () => { throw new Error("BACKUP_REVIEW_REQUIRED"); } },
    prepareNormal: async () => assert.fail("a refused backup check never reaches the restart"),
  }));
  await h.coordinator.download();
  await h.coordinator.install();
  assert.equal(h.installs(), 0);
  assert.equal(h.state().status, "error");
  assert.doesNotMatch(String(h.state().message), /BACKUP_|code=|cause=/);
  assert.match(String(h.state().message), /check before restarting did not pass/);
  const line = h.lines.find((entry) => entry.includes("restart to update refused before it started"));
  assert.ok(line, `no refusal line in updater.log: ${JSON.stringify(h.lines)}`);
  assert.match(line, /code=BACKUP_REVIEW_REQUIRED message=BACKUP_REVIEW_REQUIRED/);
});

// q1024-winupdate (MAIN-RULING 2026-11-30T17:15Z, R2): a Windows 1.0.23 -> 1.0.24 Restart and install was refused with
// UPDATER_CLEANUP_FAILED / BACKUP_UPGRADE_CLEANUP_FAILED and updater.log could not say which cleanup stage failed, because the
// cleanup callbacks in main.mjs replaced the real error with a bare code. These run main.mjs's own callback text.
const mainSource = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const cleanupCallback = (prefix) => {
  const found = [...mainSource.matchAll(new RegExp(`cleanup:(\\(\\)=>\\{${prefix}serverStopReason\\.note\\("update"\\);return cleanupDesktopForExit\\("internal"\\)\\.catch\\(error=>\\{.*?\\}\\);\\})`, "g"))];
  assert.equal(found.length, 1, `expected exactly one ${prefix ? "resumed" : "normal"} update cleanup callback in main.mjs`);
  return found[0][1];
};
const STAGE = "computer-use startup/cleanup";
const STAGE_ERROR = "Computer-use cleanup has not completed";
async function cleanupScope() {
  const scope = {
    ...(await import("./update-start-gate.mjs")),
    desktopCleanupStage: "owned harness",
    noteShutdownCause() {}, serverStopReason: { note() {} }, returnAuthority: { releasePendingInstall() {} }, cleanupFailed() {},
    // the failing stage as cleanupDesktopForExit leaves it: the stage name is set before its wait, then the wait rejects
    cleanupDesktopForExit: async () => { scope.desktopCleanupStage = STAGE; throw new Error(STAGE_ERROR); },
  };
  vm.createContext(scope);
  return scope;
}

test("a refused Restart and install names the failing cleanup stage and its error in updater.log", async () => {
  const scope = await cleanupScope();
  const cleanup = vm.runInContext(`(${cleanupCallback("")})`, scope);
  const h = harness((candidate) => prepareBackedUpInstall(candidate, {
    backup: null,
    prepareNormal: () => prepareUpdaterRestart({ environment: {}, isClosing: () => false, isCleanedUp: () => false, readActivity: async () => ({ bots: [], groups: [] }), cleanup }),
  }));
  await h.coordinator.download();
  await h.coordinator.install();
  assert.equal(h.installs(), 0);
  assert.doesNotMatch(String(h.state().message), /BACKUP_|code=|cause=|stage=/);
  const line = h.lines.find((entry) => entry.includes("restart to update refused before it started"));
  assert.ok(line, `no refusal line in updater.log: ${JSON.stringify(h.lines)}`);
  assert.match(line, /code=UPDATER_CLEANUP_FAILED/);
  assert.match(line, /stage=computer-use startup\/cleanup/);
  assert.match(line, /cause=Error: Computer-use cleanup has not completed/);
});

test("a refused resumed install names the failing cleanup stage and its error in updater.log", async (t) => {
  // the resumed path (resumeBackedUpInstall -> coordinator.resumeInstall) throws the cleanup refusal itself, unwrapped
  const base = await realpath(await mkdtemp(join(tmpdir(), "murage-refusal-log-")));
  t.after(() => safeWipe(base));
  const cacheDir = join(base, "cache"), file = join(cacheDir, "pending", "update.zip");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "candidate A");
  const info = { version: "2.0.0", files: [{ url: "update.zip", sha512: createHash("sha512").update("candidate A").digest("base64") }] };
  const updater = new EventEmitter();
  updater.on("error", () => {});
  const lines = [];
  updater.logger = { warn: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)), info: () => {}, debug: () => {} };
  updater.downloadedUpdateHelper = { cacheDir, file, versionInfo: info, fileInfo: { info: info.files[0] } };
  updater.checkForUpdates = async () => ({ isUpdateAvailable: true, updateInfo: info });
  updater.downloadUpdate = async () => { updater.emit("update-downloaded", info); return [file]; };
  let installs = 0;
  updater.quitAndInstall = () => installs++;
  const candidate = await captureUpdateCandidate(updater, { downloadedFiles: [file] });
  const coordinator = createUpdaterCoordinator(updater, () => {});
  const scope = await cleanupScope();
  const cleanup = vm.runInContext(`(${cleanupCallback('noteShutdownCause\\("automatic"\\);')})`, scope);
  const backup = { pendingUpgrade: () => ({ phase: "return-pending", candidate }), verifyUpgrade: async () => {}, markUpgradeInstallRequested: async () => {} };
  await assert.rejects(resumeBackedUpInstall({ backup, updater: coordinator, currentVersion: "1.0.0", cleanup }), (error) => error.code === "BACKUP_UPGRADE_CLEANUP_FAILED");
  assert.equal(installs, 0);
  const line = lines.find((entry) => entry.includes("restart to update refused before it started"));
  assert.ok(line, `no refusal line in updater.log: ${JSON.stringify(lines)}`);
  assert.match(line, /code=BACKUP_UPGRADE_CLEANUP_FAILED/);
  assert.match(line, /stage=computer-use startup\/cleanup/);
  assert.match(line, /cause=Error: Computer-use cleanup has not completed/);
});

test("a refused recovery-page retry keeps the failing cleanup stage and its error in the refusal", async () => {
  const start = mainSource.indexOf("    retry: async () => {"), end = mainSource.indexOf("    openDiagnostics:", start);
  assert.ok(start > 0 && end > start, "expected the recovery retry callback in main.mjs");
  const scope = {
    ...(await import("./update-start-gate.mjs")),
    desktopCleanupStage: "owned harness", updateRequester: false,
    returnAuthority: { userQuitRequested: false }, descriptor: { updatePause: true, cleanupOnly: false },
    backupScheduleHost: { noteStop() {}, reconcileStartup: () => ({ blocked: false }) },
    prepareUpdateReturn() {},
    returnToWorkspaceAfterBackup: async () => { scope.desktopCleanupStage = STAGE; throw new Error(STAGE_ERROR); },
  };
  vm.createContext(scope);
  const retry = vm.runInContext(`({${mainSource.slice(start, end)}}).retry`, scope);
  const error = await retry().then(() => assert.fail("retry must refuse"), (refused) => refused);
  assert.equal(error.code, "BACKUP_UPGRADE_CLEANUP_FAILED");
  assert.equal(error.stage, STAGE);
  assert.equal(error.cause?.message, STAGE_ERROR);
});
