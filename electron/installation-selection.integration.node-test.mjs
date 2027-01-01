import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { migrateMemorySchema } from "../server/memory/schema.ts";
import { acquireDataDirLease, dataDirLeasePaths, inspectDataDirLease } from "./data-dir-lease.mjs";
import { allocateSeparateInstallation, planSeparateInstallation, publishInstallationSelection, resolveInstallationSelection, retireUndoneInstallationSelection } from "./installation-selection.mjs";
import { assertRestoreReviewed } from "./restore-review.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const cli = fileURLToPath(new URL("../scripts/installation-recovery.ts", import.meta.url));
const roots = [], evidence = [];
const output = fileURLToPath(new URL("../.planning/0149-separate-recovery-confirm/", import.meta.url));
test.after(() => { mkdirSync(output, { recursive: true }); writeFileSync(path.join(output, "archive-integration.json"), JSON.stringify(evidence, null, 2) + "\n"); });
test.afterEach(() => { for (const root of roots.splice(0)) safeWipeSync(root); });
function fingerprint(file) { return createHash("sha256").update(readFileSync(file)).digest("hex"); }
for (const kind of ["primary", "child", "reaper"]) test(`real archive restores separately with foreign ${kind} intact across startup selection and activation`, () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "murage-separate-archive-"))); roots.push(root);
  const original = path.join(root, "original"), userData = path.join(root, "desktop"), archive = path.join(root, "snapshot.zip"); mkdirSync(original); mkdirSync(userData);
  const env = { PATH: path.dirname(process.execPath), HOME: root, USERPROFILE: root, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  const run = (args, delegated = {}) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { windowsHide: true, env: { ...env, ...delegated }, timeout: 30_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  writeFileSync(path.join(original, "config.json"), JSON.stringify({ profile: { name: "Offline archive fixture" }, instances: { fixture: { driver: "openai-compat", enabled: true, config: { key: "PRIVATE_FAKE_CANARY" } } } }));
  writeFileSync(path.join(original, "bots.json"), JSON.stringify([{ id: "bot", threadId: "thread", name: "Preserved history", autoApprove: true, computer: "host", busy: true }]));
  writeFileSync(path.join(original, "groups.json"), "[]");
  const db = new DatabaseSync(path.join(original, "messages.db"));
  db.exec("CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id)); CREATE INDEX messages_thread ON messages(thread_id); CREATE TABLE thread_state(thread_id TEXT PRIMARY KEY,active_leaf_id TEXT);");
  migrateMemorySchema(db, "active"); db.close();
  // Valid backup is produced BEFORE planting the foreign claim. No live/raw copy.
  const saved = run(["backup", "--data-dir", original, "--output", archive]);
  const paths = dataDirLeasePaths(original), dead = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { windowsHide: true, env, encoding: "utf8" }));
  const record = (host, pid = process.pid) => ({ version: 1, pid, host, token: randomUUID(), createdAt: Date.now() - 1000 });
  const foreign = record("foreign-fixture.invalid");
  let anchor = kind === "child" ? paths.childLeasePath : paths.leasePath;
  if (kind === "reaper") { const primary = record(hostname(), dead); writeFileSync(paths.leasePath, JSON.stringify(primary), { mode: 0o600 }); anchor = `${paths.leasePath}.reap-${primary.token}`; foreign.targetToken = primary.token; }
  writeFileSync(anchor, JSON.stringify(foreign), { mode: 0o600 });
  assert.equal(inspectDataDirLease(original).claimKind, kind);
  assert.equal(inspectDataDirLease(original).code, "LEASE_FOREIGN_HOST");
  const files = [...readdirSync(original).map(name => path.join(original, name)), ...readdirSync(root).filter(name => name.startsWith(path.basename(paths.leasePath))).map(name => path.join(root, name))];
  const before = files.map(file => [file, fingerprint(file)]);
  const preview = run(["plan-restore", "--archive", archive]);
  assert.equal(preview.sha256, saved.sha256);
  const plan = allocateSeparateInstallation(planSeparateInstallation(userData, original, original));
  const lease = acquireDataDirLease(plan.dataDirectory);
  let restored;
  try {
    restored = run(["restore", "--data-dir", plan.dataDirectory, "--target", "new", "--archive", archive, "--sha256", preview.sha256], lease.utilityServerLeaseEnvironment());
    assert.equal(restored.previousDataDir, null);
    publishInstallationSelection(plan, restored);
  } finally { lease.release(); }
  const selected = resolveInstallationSelection(userData, original);
  assert.equal(selected.dataDirectory, plan.dataDirectory);
  assert.throws(() => assertRestoreReviewed(selected.dataDirectory));
  const config = JSON.parse(readFileSync(path.join(selected.dataDirectory, "config.json"), "utf8"));
  assert.equal(JSON.stringify(config).includes("PRIVATE_FAKE_CANARY"), false);
  assert.equal(config.engineDiscovery, "explicit");
  assert.ok(Object.values(config.instances).every(instance => instance.enabled === false));
  assert.equal(JSON.parse(readFileSync(path.join(selected.dataDirectory, "bots.json"), "utf8"))[0].autoApprove, false);
  const memory = new DatabaseSync(path.join(selected.dataDirectory, "messages.db"), { readOnly: true });
  assert.equal(memory.prepare("SELECT mode FROM memory_meta WHERE id=1").get().mode, "paused"); memory.close();
  const report = run(["review", "--data-dir", selected.dataDirectory]);
  assert.equal(report.engines, "disabled"); assert.equal(report.schedules, "paused");
  run(["activate", "--data-dir", selected.dataDirectory, "--review-hash", report.reviewHash]);
  const startup = `import {resolveInstallationSelection} from ${JSON.stringify(new URL("./installation-selection.mjs", import.meta.url).href)};import {assertRestoreReviewed} from ${JSON.stringify(new URL("./restore-review.mjs", import.meta.url).href)};import {acquireDataDirLease} from ${JSON.stringify(new URL("./data-dir-lease.mjs", import.meta.url).href)};const s=resolveInstallationSelection(process.argv[1],process.argv[2]);const lease=acquireDataDirLease(s.dataDirectory);try{assertRestoreReviewed(s.dataDirectory);process.stdout.write(JSON.stringify(s));}finally{lease.release();}`;
  const restarted = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", startup, userData, original], { windowsHide: true, env, encoding: "utf8", timeout: 15_000 }));
  assert.equal(restarted.dataDirectory, selected.dataDirectory);
  assert.deepEqual(files.map(file => [file, fingerprint(file)]), before);
  assert.equal(inspectDataDirLease(original).code, "LEASE_FOREIGN_HOST");
  evidence.push({ kind, result: "PASS", snapshotId: saved.snapshotId, originalAndAnchorHashesUnchanged: true, pausedMemory: true, engines: report.engines, schedules: report.schedules, freshProcessSelection: true });
});
// B1 (0.1.52 R2-T1): after a separate restore, MURAGE_DATA_DIR/~/.murage still
// name the retained original. A fresh relaunch resolves the selector exactly
// like main's acquireDesktopDataOwner, then invokes the real recorder save
// handler. Only the selected installation may gain the skill.
test("recorder save after separate restore writes only the selected installation", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "murage-separate-recorder-"))); roots.push(root);
  const original = path.join(root, "original"), userData = path.join(root, "desktop"), archive = path.join(root, "snapshot.zip"); mkdirSync(original); mkdirSync(userData);
  const env = { PATH: path.dirname(process.execPath), HOME: root, USERPROFILE: root, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  const run = (args, delegated = {}) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { windowsHide: true, env: { ...env, ...delegated }, timeout: 30_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  writeFileSync(path.join(original, "config.json"), JSON.stringify({ profile: { name: "Recorder root fixture" } }));
  writeFileSync(path.join(original, "bots.json"), JSON.stringify([{ id: "bot", threadId: "thread", name: "Original sentinel" }]));
  writeFileSync(path.join(original, "groups.json"), "[]");
  const db = new DatabaseSync(path.join(original, "messages.db"));
  db.exec("CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id)); CREATE INDEX messages_thread ON messages(thread_id); CREATE TABLE thread_state(thread_id TEXT PRIMARY KEY,active_leaf_id TEXT);");
  migrateMemorySchema(db, "active"); db.close();
  run(["backup", "--data-dir", original, "--output", archive]);
  // The original stays held by a foreign host throughout.
  const paths = dataDirLeasePaths(original);
  writeFileSync(paths.leasePath, JSON.stringify({ version: 1, pid: process.pid, host: "foreign-fixture.invalid", token: randomUUID(), createdAt: Date.now() - 1000 }), { mode: 0o600 });
  const files = [...readdirSync(original).map(name => path.join(original, name)), ...readdirSync(root).filter(name => name.startsWith(path.basename(paths.leasePath))).map(name => path.join(root, name))];
  const before = files.map(file => [file, fingerprint(file)]);
  const preview = run(["plan-restore", "--archive", archive]);
  const plan = allocateSeparateInstallation(planSeparateInstallation(userData, original, original));
  const lease = acquireDataDirLease(plan.dataDirectory);
  try {
    publishInstallationSelection(plan, run(["restore", "--data-dir", plan.dataDirectory, "--target", "new", "--archive", archive, "--sha256", preview.sha256], lease.utilityServerLeaseEnvironment()));
  } finally { lease.release(); }
  const report = run(["review", "--data-dir", plan.dataDirectory]);
  run(["activate", "--data-dir", plan.dataDirectory, "--review-hash", report.reviewHash]);

  const href = (file) => JSON.stringify(new URL(file, import.meta.url).href);
  const relaunch = `
    import {resolveInstallationSelection} from ${href("./installation-selection.mjs")};
    import {assertRestoreReviewed} from ${href("./restore-review.mjs")};
    import {acquireDataDirLease, dataDirLeasePaths} from ${href("./data-dir-lease.mjs")};
    import {activeDesktopDataRoot, createSkillRecordingSaveHandler} from ${href("./native-file-handlers.mjs")};
    import {saveSkillRecording} from ${href("./skill-recording-store.mjs")};
    import {existsSync} from "node:fs";
    import path from "node:path";
    const [userData, home] = process.argv.slice(1);
    // Mirrors main.mjs acquireDesktopDataOwner: the parent environment still names the original.
    const canonical = dataDirLeasePaths(process.env.MURAGE_DATA_DIR ?? path.join(home, ".murage")).canonicalDataDir;
    const selection = resolveInstallationSelection(userData, canonical);
    const owner = acquireDataDirLease(selection.dataDirectory);
    try {
      assertRestoreReviewed(selection.dataDirectory);
      const origin = "http://127.0.0.1:8799";
      const mainFrame = { url: origin + "/", detached: false };
      const webContents = { mainFrame, isDestroyed: () => false };
      const window = { webContents, isDestroyed: () => false };
      const event = { sender: webContents, senderFrame: mainFrame };
      const owned = { packaged: true, recovery: false, closing: false, owner, dataDirectory: selection.dataDirectory, env: process.env, home };
      const handlerFor = (state, windowFor = () => window) => createSkillRecordingSaveHandler({ window: windowFor, origin: () => origin, activeRoot: () => activeDesktopDataRoot(state), saveRecording: saveSkillRecording });
      const payload = { name: "Recovered expense", description: "Saved after separate restore", events: [{ type: "click", atMs: 5, app: "Finder", name: "Open" }] };
      const refusals = [];
      for (const [state, windowFor] of [[{ ...owned, recovery: true }], [{ ...owned, closing: true }], [{ ...owned, owner: null }], [owned, () => null], [owned, () => ({ webContents: { mainFrame: {} }, isDestroyed: () => false })]]) {
        try { handlerFor(state, windowFor)(event, payload); refusals.push("saved"); } catch (error) { refusals.push(error.code); }
      }
      const skillsBeforeSave = [existsSync(path.join(selection.dataDirectory, "skills")), existsSync(path.join(canonical, "skills"))];
      const result = handlerFor(owned)(event, payload);
      process.stdout.write(JSON.stringify({ selected: selection.dataDirectory, requested: canonical, refusals, skillsBeforeSave, result }));
    } finally { owner.release(); }`;
  const relaunched = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", relaunch, userData, root], { windowsHide: true, env: { ...env, MURAGE_DATA_DIR: original }, encoding: "utf8", timeout: 15_000 }));

  assert.equal(relaunched.selected, plan.dataDirectory);
  // Windows canonical roots are deliberately case-folded (data-dir-lease.mjs).
  assert.equal(relaunched.requested, dataDirLeasePaths(original).canonicalDataDir);
  assert.deepEqual(relaunched.refusals, ["NATIVE_ROOT_RECOVERY", "NATIVE_ROOT_CLOSING", "NATIVE_ROOT_UNOWNED", "NATIVE_SENDER_UNTRUSTED", "NATIVE_SENDER_UNTRUSTED"]);
  assert.deepEqual(relaunched.skillsBeforeSave, [false, false], "refused saves created no skills directory in either installation");
  assert.ok(relaunched.result.path.startsWith(path.join(plan.dataDirectory, "skills") + path.sep), relaunched.result.path);
  assert.equal(readFileSync(path.join(relaunched.result.path, "SKILL.md"), "utf8").includes("name: recovered-expense"), true);
  assert.equal(existsSync(path.join(original, "skills")), false);
  assert.equal(existsSync(path.join(root, ".murage")), false);
  assert.deepEqual(files.map(file => [file, fingerprint(file)]), before);
  assert.equal(inspectDataDirLease(original).code, "LEASE_FOREIGN_HOST");
  assert.equal(inspectDataDirLease(plan.dataDirectory).status, "available", "the relaunch released the selected installation lease");
  evidence.push({ kind: "recorder-save", result: "PASS", selectedOnly: true, originalAndAnchorHashesUnchanged: true, refusedBeforeMkdir: true });
});

test("changed archive hash cannot publish startup selection", () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "murage-separate-hash-"))); roots.push(root);
  const original = path.join(root, "original"), userData = path.join(root, "desktop"); mkdirSync(original); mkdirSync(userData);
  writeFileSync(path.join(original, "config.json"), "{}");
  const archive = path.join(root, "snapshot.zip"), env = { PATH: path.dirname(process.execPath), HOME: root, USERPROFILE: root };
  execFileSync(process.execPath, [cli, "backup", "--data-dir", original, "--output", archive], { windowsHide: true, env, stdio: "pipe", timeout: 30_000 });
  const plan = allocateSeparateInstallation(planSeparateInstallation(userData, original, original));
  let failure;
  try { execFileSync(process.execPath, [cli, "restore", "--data-dir", plan.dataDirectory, "--target", "new", "--archive", archive, "--sha256", "0".repeat(64)], { windowsHide: true, env, stdio: "pipe", timeout: 30_000 }); } catch (error) { failure = error; }
  assert.equal(JSON.parse(String(failure.stderr)).error, "ARCHIVE_HASH_CHANGED");
  assert.equal(existsSync(plan.selector), false);
  assert.equal(resolveInstallationSelection(userData, original).dataDirectory, dataDirLeasePaths(original).canonicalDataDir);
  evidence.push({ kind: "hash-mismatch", result: "PASS", selectorNotPublished: true });
});

// D2 (0.1.60 Windows re-test 3): "Undo a restore" of a separate installation
// moved its data aside but left the selector naming it, so every start failed
// with STARTUP_FAILED. The undo retires the selector (kept, renamed) and the
// original opens; an install already stuck that way is repaired at startup.
for (const via of ["undo", "startup"]) test(`undoing a separate restore hands startup back to the original (${via})`, () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "murage-separate-undo-"))); roots.push(root);
  const original = path.join(root, "original"), userData = path.join(root, "desktop"), archive = path.join(root, "snapshot.zip"); mkdirSync(original); mkdirSync(userData);
  const env = { PATH: path.dirname(process.execPath), HOME: root, USERPROFILE: root, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  const run = (args, delegated = {}) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { windowsHide: true, env: { ...env, ...delegated }, timeout: 30_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  writeFileSync(path.join(original, "config.json"), JSON.stringify({ profile: { name: "Undo fixture" }, instances: {} }));
  writeFileSync(path.join(original, "bots.json"), "[]"); writeFileSync(path.join(original, "groups.json"), "[]");
  const db = new DatabaseSync(path.join(original, "messages.db"));
  db.exec("CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id)); CREATE INDEX messages_thread ON messages(thread_id); CREATE TABLE thread_state(thread_id TEXT PRIMARY KEY, active_leaf_id TEXT);");
  migrateMemorySchema(db, "active"); db.close();
  const saved = run(["backup", "--data-dir", original, "--output", archive]);
  const plan = allocateSeparateInstallation(planSeparateInstallation(userData, original, original));
  let lease = acquireDataDirLease(plan.dataDirectory);
  try { publishInstallationSelection(plan, run(["restore", "--data-dir", plan.dataDirectory, "--target", "new", "--archive", archive, "--sha256", saved.sha256], lease.utilityServerLeaseEnvironment())); }
  finally { lease.release(); }
  const selected = resolveInstallationSelection(userData, original);
  assert.equal(selected.dataDirectory, plan.dataDirectory);
  // Refused while the selected installation is still there.
  assert.throws(() => retireUndoneInstallationSelection(userData, original, selected.dataDirectory), { code: "INSTALLATION_SELECTION_INVALID" });
  lease = acquireDataDirLease(selected.dataDirectory);
  try {
    // MC63: the packaged command refuses to undo a separate installation (its Forgets would stay behind); the desktop Undo carries them first
    // and then passes forgetsCarried, as the child below does.
    assert.throws(() => run(["rollback", "--data-dir", selected.dataDirectory], lease.utilityServerLeaseEnvironment()), error => JSON.parse(String(error.stderr).trim()).error === "SEPARATE_RESTORE_UNDO_IN_MURAGE");
    assert.equal(existsSync(selected.dataDirectory), true);
    const undo = `import { rollbackInstallationRestore } from ${JSON.stringify(new URL("../server/installation-restore.ts", import.meta.url).href)};
      process.stdout.write(JSON.stringify(rollbackInstallationRestore(${JSON.stringify(selected.dataDirectory)}, { forgetsCarried: true })));`;
    assert.equal(JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", undo], { windowsHide: true, env: { ...env, ...lease.utilityServerLeaseEnvironment() }, timeout: 30_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).status, "rolled-back");
  }
  finally { lease.release(); }
  assert.equal(existsSync(selected.dataDirectory), false);
  if (via === "undo") assert.equal(retireUndoneInstallationSelection(userData, original, selected.dataDirectory), true);
  const next = resolveInstallationSelection(userData, original);
  assert.deepEqual(next, { dataDirectory: dataDirLeasePaths(original).canonicalDataDir, selected: false });
  const retired = readdirSync(userData).filter(name => name.endsWith(`.${plan.id}.retired`));
  assert.equal(retired.length, 1);
  assert.equal(readdirSync(userData).some(name => /^installation-selection-[a-f0-9]{64}\.json$/.test(name)), false);
  // The original is untouched and opens.
  assert.equal(JSON.parse(readFileSync(path.join(original, "config.json"), "utf8")).profile.name, "Undo fixture");
});

// MC63 n1c (rv-restoreforget1-n1b-opus notes 1 and 2). A selected separate installation (hadOriginal=false), restored by the real command.
function selectedSeparate(prefix) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), prefix))); roots.push(root);
  const original = path.join(root, "original"), userData = path.join(root, "desktop"), archive = path.join(root, "snapshot.zip"); mkdirSync(original); mkdirSync(userData);
  const env = { PATH: path.dirname(process.execPath), HOME: root, USERPROFILE: root, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) };
  const run = (args, delegated = {}) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { windowsHide: true, env: { ...env, ...delegated }, timeout: 30_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  writeFileSync(path.join(original, "config.json"), JSON.stringify({ profile: { name: "Undo fixture" }, instances: {} }));
  writeFileSync(path.join(original, "bots.json"), "[]"); writeFileSync(path.join(original, "groups.json"), "[]");
  const db = new DatabaseSync(path.join(original, "messages.db"));
  db.exec("CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id)); CREATE INDEX messages_thread ON messages(thread_id); CREATE TABLE thread_state(thread_id TEXT PRIMARY KEY, active_leaf_id TEXT);");
  migrateMemorySchema(db, "active"); db.close();
  const saved = run(["backup", "--data-dir", original, "--output", archive]);
  const plan = allocateSeparateInstallation(planSeparateInstallation(userData, original, original));
  const lease = acquireDataDirLease(plan.dataDirectory);
  try { publishInstallationSelection(plan, run(["restore", "--data-dir", plan.dataDirectory, "--target", "new", "--archive", archive, "--sha256", saved.sha256], lease.utilityServerLeaseEnvironment())); }
  finally { lease.release(); }
  assert.equal(resolveInstallationSelection(userData, original).dataDirectory, plan.dataDirectory);
  return { root, original, userData, archive, saved, plan, env, run };
}

// Note 1: the desktop Undo (it carried the copy's Forgets, so it passes forgetsCarried) stops after the copy was moved aside and before the
// receipt rename. The copy is gone, its journal is still the startup barrier and there is no `.rolled-back` receipt: on 65000b5993 the
// command refused (SEPARATE_RESTORE_UNDO_IN_MURAGE) and every start failed to pick an owner (INSTALLATION_SELECTION_INVALID). Now both
// finish it and the original opens. A fresh Undo, from the receipt, is still refused without the proof.
for (const via of ["command", "startup"]) test(`an Undo of a separate restore stopped after the copy was moved aside can be finished (${via})`, () => {
  const { original, userData, plan, env, run } = selectedSeparate("murage-separate-stopped-");
  const transactionId = JSON.parse(readFileSync(path.join(path.dirname(plan.dataDirectory), "selection-record.json"), "utf8")).transactionId;
  const journal = `${dataDirLeasePaths(plan.dataDirectory).leasePath}.restore.json`;
  const rolledBack = path.join(path.dirname(plan.dataDirectory), `.data.restore-${transactionId}.receipt.json.rolled-back`);
  let lease = acquireDataDirLease(plan.dataDirectory);
  try {
    assert.throws(() => run(["rollback", "--data-dir", plan.dataDirectory], lease.utilityServerLeaseEnvironment()), error => JSON.parse(String(error.stderr).trim()).error === "SEPARATE_RESTORE_UNDO_IN_MURAGE", "a fresh Undo from the command is refused");
    const stopped = `import { rollbackInstallationRestore } from ${JSON.stringify(new URL("../server/installation-restore.ts", import.meta.url).href)};
      rollbackInstallationRestore(${JSON.stringify(plan.dataDirectory)}, { forgetsCarried: true, checkpoint: phase => { if (phase === "candidate-retained") throw new Error("power lost"); } });`;
    assert.throws(() => execFileSync(process.execPath, ["--input-type=module", "-e", stopped], { windowsHide: true, env: { ...env, ...lease.utilityServerLeaseEnvironment() }, timeout: 30_000, stdio: "pipe" }));
  } finally { lease.release(); }
  assert.equal(existsSync(plan.dataDirectory), false, "precondition: the copy was moved aside");
  assert.equal(existsSync(journal), true, "precondition: its journal is still the startup barrier");
  assert.equal(existsSync(rolledBack), false, "precondition: no .rolled-back receipt");
  if (via === "command") {
    lease = acquireDataDirLease(plan.dataDirectory);
    try { assert.equal(run(["rollback", "--data-dir", plan.dataDirectory], lease.utilityServerLeaseEnvironment()).status, "rolled-back", "the command finishes the Undo"); }
    finally { lease.release(); }
  }
  assert.deepEqual(resolveInstallationSelection(userData, original), { dataDirectory: dataDirLeasePaths(original).canonicalDataDir, selected: false }, "the original opens");
  assert.equal(existsSync(rolledBack), true);
  assert.equal(existsSync(journal), false);
  assert.equal(readdirSync(userData).filter(name => name.endsWith(`.${plan.id}.retired`)).length, 1, "the selection is retired");
  assert.equal(existsSync(path.join(path.dirname(plan.dataDirectory), `.data.restore-${transactionId}.retained`)), true, "the copy is kept");
});

// Note 2: a second restore in place inside the selected copy (hadOriginal=true), then Undo. The Undo undid only that inner restore, so the
// copy is back as it was and stays the installation: "kept", not INSTALLATION_SELECTION_INVALID (65000b5993), which showed the Undo as failed.
test("undoing a restore made inside the selected copy keeps the selection", () => {
  const { original, userData, archive, saved, plan, run } = selectedSeparate("murage-separate-inner-");
  const lease = acquireDataDirLease(plan.dataDirectory);
  let inner;
  try {
    // The copy was approved and used, then the same backup restored into it in place.
    run(["activate", "--data-dir", plan.dataDirectory, "--review-hash", run(["review", "--data-dir", plan.dataDirectory], lease.utilityServerLeaseEnvironment()).reviewHash], lease.utilityServerLeaseEnvironment());
    assert.equal(run(["restore", "--data-dir", plan.dataDirectory, "--archive", archive, "--sha256", saved.sha256], lease.utilityServerLeaseEnvironment()).status, "restored-review-required");
    inner = run(["rollback", "--data-dir", plan.dataDirectory], lease.utilityServerLeaseEnvironment());
  } finally { lease.release(); }
  assert.equal(inner.status, "rolled-back");
  assert.equal(existsSync(plan.dataDirectory), true, "precondition: the copy is back");
  assert.equal(retireUndoneInstallationSelection(userData, original, plan.dataDirectory, inner.receipt), "kept");
  assert.equal(resolveInstallationSelection(userData, original).dataDirectory, plan.dataDirectory, "the copy still opens");
  // Without that inner receipt the copy's presence is still refused.
  assert.throws(() => retireUndoneInstallationSelection(userData, original, plan.dataDirectory), { code: "INSTALLATION_SELECTION_INVALID" });
  assert.throws(() => retireUndoneInstallationSelection(userData, original, plan.dataDirectory, inner.receipt.replace(/restore-[a-f0-9-]{36}/, `restore-${randomUUID()}`)), { code: "INSTALLATION_SELECTION_INVALID" });
});
