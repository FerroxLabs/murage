// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness, main.mjs dropRefusedSeparateInstallation and installation-selection.mjs discardSeparateInstallation with its sweep
// at the next start = cl-restoreforget1-n1 (MC63 task 5, rv-restoreforget1-opus note 5); the separate restore = main.mjs
// runSeparateDesktopRecovery; the selection = installation-selection.mjs.
// A restore into a separate installation that is refused before its selection is published (here: the carry of the original's Forgets
// refuses, as the retry-then-refuse reader does after an antivirus lock) leaves a half-made copy holding the backup's words, among them
// words forgotten since. Nothing ever opens it, so it is removed; a removal that fails is finished at the next start. A copy whose
// selection was published, or that the selector names, is never removed.
// Runs the real runSeparateDesktopRecovery body from electron/main.mjs with the real plan, allocation, publication and discard; only the
// worker (it writes the copy), the leases and the carry are stubbed. 1b7ee0552a: the copy stays on disk with the words (RED at "removed").
// Mutants: no dropRefusedSeparateInstallation call (RED at "removed"); no marker before the removal (RED at "the next start removes it").
// CRASH (MC63 notes round 2 task 2, owner cl-restoreforget1-n2): the app is killed after the worker wrote the copy, before the restore
// finished, so no finally runs. The marker written at allocation makes the next start remove the copy. 843c1c7f77 wrote the marker only in
// the discard, so the copy kept the words at rest for good (RED at "the next start removes the copy"). A restore still under way (its
// data lease held by a live owner) is never swept, and a published selection drops its marker. Mutants: no marker at allocation (RED at
// CRASH); no lease check in the sweep (RED at "under way").
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as selection from "./installation-selection.mjs";
import { acquireDataDirLease, dataDirLeasePaths } from "./data-dir-lease.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const WORD = "fixture-marrowfen";
const { allocateSeparateInstallation, planSeparateInstallation, publishInstallationSelection, resolveInstallationSelection } = selection;
// a build without the discard (1b7ee0552a) runs every row and fails at its assertions, not at the import
const discardSeparateInstallation = selection.discardSeparateInstallation ?? (() => "kept");
const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const between = (start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));
const roots = [];
test.afterEach(() => { for (const root of roots.splice(0)) { chmodTree(root); safeWipeSync(root); } });
function chmodTree(dir) { try { chmodSync(dir, 0o700); for (const name of readdirSync(dir, { withFileTypes: true })) if (name.isDirectory()) chmodTree(path.join(dir, name.name)); } catch { /* gone */ } }

function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "murage-separate-discard-"))); roots.push(root);
  const userData = path.join(root, "desktop"), requested = path.join(root, "original"); mkdirSync(userData); mkdirSync(requested);
  // main holds the canonical spelling (acquireDesktopDataOwner: dataDirLeasePaths), which is case-folded on Windows
  const original = dataDirLeasePaths(requested).canonicalDataDir;
  return { root, userData, original, plan: planSeparateInstallation(userData, original, original) };
}
/** A folder whose content cannot be removed until `allow`: mode bits do that on Mac and Linux; on Windows, where they do nothing, an ACL
 * that denies deleting the folder's children and the file itself. */
const EVERYONE = "*S-1-1-0", icacls = (...args) => execFileSync("icacls", args, { stdio: "ignore", windowsHide: true, timeout: 30_000 });
function denyRemoval(dir) {
  if (process.platform !== "win32") return chmodSync(dir, 0o500);
  icacls(path.join(dir, "notes.md"), "/deny", `${EVERYONE}:(DE)`); icacls(dir, "/deny", `${EVERYONE}:(DE,DC)`);
}
function allowRemoval(dir) {
  if (process.platform !== "win32") return chmodSync(dir, 0o700);
  icacls(dir, "/remove:d", EVERYONE); icacls(path.join(dir, "notes.md"), "/remove:d", EVERYONE);
}
/** What the restore worker leaves in the new copy: the backup's conversations (with the words) and its receipt. */
function workerWrites(dataDirectory) {
  mkdirSync(dataDirectory);
  const snapshotId = randomUUID(), transactionId = randomUUID(), archiveSha256 = "a".repeat(64);
  writeFileSync(path.join(dataDirectory, "messages.db"), `fixture conversations holding ${WORD}`);
  mkdirSync(path.join(dataDirectory, "workspaces", "fixture-bot"), { recursive: true });
  writeFileSync(path.join(dataDirectory, "workspaces", "fixture-bot", "notes.md"), `the ${WORD} line`);
  writeFileSync(path.join(dataDirectory, "restore-review.json"), JSON.stringify({ version: 1, status: "review-required", snapshotId, transactionId, archiveSha256 }));
  writeFileSync(path.join(dataDirectory, "restored-connections.json"), JSON.stringify({ version: 1, id: randomUUID() }));
  const receipt = path.join(path.dirname(dataDirectory), `.data.restore-${transactionId}.receipt.json`);
  writeFileSync(receipt, JSON.stringify({ version: 1, id: transactionId, hadOriginal: false, phase: "candidate-installed", snapshotId, archiveSha256 }));
  return { ok: true, operation: "restore", status: "restored-review-required", activationAvailable: false, previousDataDir: null, snapshotId, sha256: archiveSha256, receipt };
}
/** The real runSeparateDesktopRecovery (and the helpers declared after it) from main.mjs; `carry` is the original's Forget carry. */
function session(f, carry, { beforeRelease = () => {}, killed = false } = {}) {
  const events = [];
  const loader = 'await import(pathToFileURL(path.join(process.resourcesPath, "server", "memory", "restore.js")).href)';
  const body = between("async function runSeparateDesktopRecovery(", "async function runEncryptedSeparateDesktopRecovery(").split(loader).join("await loadMemoryRestore()");
  const scope = {
    canRestoreSeparateInstallation: () => true, desktopShutdownStarted: false, desktopDataDir: f.original, path, process: { resourcesPath: "/package" }, pathToFileURL,
    allocateSeparateInstallation, publishInstallationSelection: (allocated, result) => { events.push("publish"); return publishInstallationSelection(allocated, result); },
    discardSeparateInstallation: allocated => { events.push("discard"); return discardSeparateInstallation(allocated); },
    acquireDataDirLease: () => ({ utilityServerLeaseEnvironment: () => ({}), release: () => { beforeRelease(); events.push("release-new"); } }),
    runDesktopRecovery: async (operation, parameters, authority) => {
      events.push(`worker ${operation}`);
      const result = workerWrites(authority.dataDirectory);
      // `killed`: the app stops here (killed, power lost); the session never comes back and no finally runs
      if (killed) await new Promise(() => {});
      return result;
    },
    loadMemoryRestore: async () => ({ mergeOriginalMemoryDeletions: (from, to) => { events.push("carry"); carry(from, to); } }),
  };
  const made = new Function(...Object.keys(scope), "let retainedSeparateDirectory=null;" + body + ";return {run:runSeparateDesktopRecovery,retained:()=>retainedSeparateDirectory};")(...Object.values(scope));
  return { ...made, events };
}
const refusedCarry = () => { throw Object.assign(new Error("Murage database snapshot refused (RESTORE_PREPARATION_FAILED)."), { code: "RESTORE_PREPARATION_FAILED", path: "messages.db" }); };
const holdsWord = dir => existsSync(dir) && readdirSync(dir, { recursive: true }).some(name => { const file = path.join(dir, String(name)); try { return readFileSync(file, "utf8").includes(WORD); } catch { return false; } });

test("REFUSED a separate restore refused before selection: the half-made copy and its words are removed, the selector is unchanged", async () => {
  const f = fixture(), s = session(f, refusedCarry);
  await assert.rejects(s.run({ archive: "/chosen/backup.zip", sha256: "a".repeat(64) }, f.plan), { code: "RESTORE_PREPARATION_FAILED" });
  assert.deepEqual(s.events.slice(0, 2), ["worker restore", "carry"], "the copy was made, then the carry refused");
  assert.equal(s.events.includes("publish"), false, "never selected");
  assert.equal(existsSync(f.plan.container), false, "the half-made copy is removed");
  assert.equal(holdsWord(f.plan.storage), false, "no file under the recovered installations holds the words");
  assert.equal(existsSync(path.join(f.plan.storage, `.discard-${f.plan.id}.json`)), false, "nothing is left for the next start");
  assert.equal(s.retained(), null, "the page names no kept folder");
  assert.equal(existsSync(f.plan.selector), false, "the selector was never written");
  assert.deepEqual(resolveInstallationSelection(f.userData, f.original), { dataDirectory: f.original, selected: false }, "the next start opens the original");
  assert.ok(s.events.indexOf("release-new") < s.events.indexOf("discard"), "the copy's lease is released before it is removed");
});

test("REFUSED the removal fails (a file held open): it is finished at the next start, never left behind", async () => {
  const f = fixture();
  let locked;
  const s = session(f, refusedCarry, { beforeRelease: () => { locked = path.join(f.plan.dataDirectory, "workspaces", "fixture-bot"); denyRemoval(locked); } });
  await assert.rejects(s.run({ archive: "/chosen/backup.zip", sha256: "a".repeat(64) }, f.plan), { code: "RESTORE_PREPARATION_FAILED" });
  const marker = path.join(f.plan.storage, `.discard-${f.plan.id}.json`);
  assert.equal(existsSync(marker), true, "a marker records the removal still owed");
  assert.equal(holdsWord(locked), true, "precondition: the held part is still there");
  allowRemoval(locked);
  assert.deepEqual(resolveInstallationSelection(f.userData, f.original), { dataDirectory: f.original, selected: false });
  assert.equal(existsSync(f.plan.container), false, "the next start removes it");
  assert.equal(existsSync(marker), false, "and its marker");
  assert.equal(holdsWord(f.plan.storage), false, "no words left at rest");
});

test("KEPT a copy whose selection was published is never removed, by the discard or by the sweep at the next start", async () => {
  const f = fixture(), s = session(f, () => {});
  const done = await s.run({ archive: "/chosen/backup.zip", sha256: "a".repeat(64) }, f.plan);
  assert.equal(done.separateDataDirectory, f.plan.dataDirectory);
  assert.equal(s.events.includes("discard"), false, "a selected copy is not discarded");
  const allocated = { ...f.plan, containerIdentity: JSON.parse(readFileSync(f.plan.selector, "utf8")).containerIdentity };
  assert.equal(discardSeparateInstallation(allocated), "kept", "the selector names it: kept");
  writeFileSync(path.join(f.plan.storage, `.discard-${f.plan.id}.json`), JSON.stringify({ version: 1, id: f.plan.id, containerIdentity: allocated.containerIdentity }));
  assert.equal(resolveInstallationSelection(f.userData, f.original).selected, true, "the selection still opens");
  assert.equal(existsSync(f.plan.dataDirectory), true, "the selected copy is still there");
});

/** The next start: a fresh copy of the selection module, as a new process loads it (nothing of the killed session is in it). */
let starts = 0;
const nextStart = async () => (await import(`./installation-selection.mjs?next-start-${++starts}`)).resolveInstallationSelection;

test("CRASH the app is killed after the worker wrote the copy, before the restore finished: the next start removes the copy and its words", async () => {
  const f = fixture();
  const s = session(f, () => {}, { killed: true });
  // the worker wrote the backup's words into the copy; the session never comes back (killed), so no finally runs
  s.run({ archive: "/chosen/backup.zip", sha256: "a".repeat(64) }, f.plan).catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.events.includes("worker restore"), true, "precondition: the worker ran");
  assert.equal(holdsWord(f.plan.container), true, "precondition: the copy holds the backup's words");
  assert.equal(s.events.includes("publish"), false, "precondition: never selected");
  const resolve = await nextStart();
  assert.deepEqual(resolve(f.userData, f.original), { dataDirectory: f.original, selected: false }, "the next start opens the original");
  assert.equal(existsSync(f.plan.container), false, "the next start removes the copy");
  assert.equal(holdsWord(f.plan.storage), false, "no words left at rest");
  assert.deepEqual(readdirSync(f.plan.storage), [], "nothing left behind, marker included");
});

test("CRASH control: a copy whose restore is still under way (its data held by a live owner) is never swept; a published one drops its marker", async () => {
  const f = fixture();
  const allocated = allocateSeparateInstallation(f.plan);
  const marker = path.join(f.plan.storage, `.discard-${f.plan.id}.json`);
  assert.equal(existsSync(marker), true, "the copy is owed a removal from its allocation");
  const lease = acquireDataDirLease(allocated.dataDirectory);
  try {
    const result = workerWrites(allocated.dataDirectory);
    const resolve = await nextStart();
    assert.equal(resolve(f.userData, f.original).selected, false);
    assert.equal(holdsWord(allocated.dataDirectory), true, "a restore under way is not swept");
    publishInstallationSelection(allocated, result);
  } finally { lease.release(); }
  assert.equal(existsSync(marker), false, "published: no longer owed a removal");
  assert.equal(resolveInstallationSelection(f.userData, f.original).selected, true, "the selection opens");
  assert.equal(existsSync(f.plan.dataDirectory), true, "the selected copy is kept");
});

// TWO INSTALLATIONS (MC63 restore lane final round, item 4): recovered-installations is shared by every installation of the profile. B
// published its copy, and the app was killed before B's marker went (the state publishInstallationSelection leaves between the selector
// rename and the marker removal). The next start is installation A's: it must never sweep B's copy. fcdac264f4 swept every marker whose
// copy's lease was free, so A's start removed B's selected copy (RED at "B's copy is untouched"). Mutant: the sweep without the owner check
// (RED there).
test("TWO INSTALLATIONS B's marker survives a crash after B's copy was published: A's start leaves B's copy untouched; A's own crash copy is still swept", async () => {
  const f = fixture();
  const rootB = path.join(f.root, "original-b"); mkdirSync(rootB);
  const planB = planSeparateInstallation(f.userData, rootB, rootB);
  const allocatedB = allocateSeparateInstallation(planB);
  const markerB = path.join(planB.storage, `.discard-${planB.id}.json`), markerBytes = readFileSync(markerB);
  publishInstallationSelection(allocatedB, workerWrites(allocatedB.dataDirectory));
  // killed between the selector rename and the marker removal: the marker is still there
  writeFileSync(markerB, markerBytes);
  const copyB = readdirSync(planB.container, { recursive: true }).map(String).sort();
  // A's own copy, made by a restore killed before it finished
  const allocatedA = allocateSeparateInstallation(f.plan);
  workerWrites(allocatedA.dataDirectory);
  const resolve = await nextStart();
  assert.deepEqual(resolve(f.userData, f.original), { dataDirectory: f.original, selected: false }, "A's start opens A's original");
  assert.equal(existsSync(planB.dataDirectory), true, "B's copy is untouched");
  assert.deepEqual(readdirSync(planB.container, { recursive: true }).map(String).sort(), copyB, "every file of B's copy is still there");
  assert.equal(holdsWord(planB.dataDirectory), true, "B's conversations are still there");
  assert.equal(existsSync(f.plan.container), false, "A's own crash copy is still swept");
  assert.equal(resolve(f.userData, rootB).selected, true, "B's selection still opens at B's start");
  assert.equal(existsSync(markerB), false, "and B's own start drops B's stale marker");
});
