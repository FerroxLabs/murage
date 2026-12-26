import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as background from "./background-login.mjs";
import { dataDirLeasePaths } from "./data-dir-lease.mjs";
import { allocateSeparateInstallation, planSeparateInstallation, publishInstallationSelection, resolveInstallationSelection } from "./installation-selection.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
const roots = [];
test.afterEach(() => { for (const root of roots.splice(0)) safeWipeSync(root); });
function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "murage-selection-test-"))); roots.push(root);
  const userData = path.join(root, "desktop"), original = path.join(root, "original"); mkdirSync(userData); mkdirSync(original);
  return { root, userData, original, plan: planSeparateInstallation(userData, original, original) };
}
function restored(plan) {
  const allocated = allocateSeparateInstallation(plan); mkdirSync(allocated.dataDirectory);
  const snapshotId = randomUUID(), transactionId = randomUUID(), archiveSha256 = "a".repeat(64);
  writeFileSync(path.join(allocated.dataDirectory, "restore-review.json"), JSON.stringify({ version: 1, status: "review-required", snapshotId, transactionId, archiveSha256 }));
  writeFileSync(path.join(allocated.dataDirectory, "restored-connections.json"), JSON.stringify({ version: 1, id: randomUUID() }));
  const receipt = path.join(allocated.container, `.data.restore-${transactionId}.receipt.json`);
  writeFileSync(receipt, JSON.stringify({ version: 1, id: transactionId, hadOriginal: false, phase: "candidate-installed", snapshotId, archiveSha256 }));
  return { allocated, result: { ok: true, operation: "restore", status: "restored-review-required", activationAvailable: false, previousDataDir: null, snapshotId, sha256: archiveSha256, receipt } };
}
test("planning is read-only and allocation never adopts an existing container", () => {
  const f = fixture(); assert.equal(existsSync(f.plan.storage), false);
  allocateSeparateInstallation(f.plan);
  assert.equal(existsSync(f.plan.dataDirectory), false);
  assert.throws(() => allocateSeparateInstallation(f.plan), { code: "EEXIST" });
});
test("published selection resolves only the matching requested installation", () => {
  const f = fixture(), r = restored(f.plan); publishInstallationSelection(r.allocated, r.result);
  assert.equal(resolveInstallationSelection(f.userData, f.original).dataDirectory, f.plan.dataDirectory);
  const other = path.join(f.root, "explicit-other");
  assert.deepEqual(resolveInstallationSelection(f.userData, other), { dataDirectory: dataDirLeasePaths(other).canonicalDataDir, selected: false });
});
test("missing, redirected or changed selected metadata fails closed", () => {
  const f = fixture(), r = restored(f.plan); publishInstallationSelection(r.allocated, r.result);
  const retained = path.join(f.root, "retained-data"); renameSync(f.plan.dataDirectory, retained);
  assert.throws(() => resolveInstallationSelection(f.userData, f.original), { code: "INSTALLATION_SELECTION_INVALID" });
  symlinkSync(retained, f.plan.dataDirectory, "dir");
  assert.throws(() => resolveInstallationSelection(f.userData, f.original), { code: "INSTALLATION_SELECTION_INVALID" });
  rmSync(f.plan.dataDirectory); renameSync(retained, f.plan.dataDirectory);
  writeFileSync(path.join(f.plan.container, "selection-record.json"), "{}");
  assert.throws(() => resolveInstallationSelection(f.userData, f.original), { code: "INSTALLATION_SELECTION_INVALID" });
});
test("overlap and managed-storage aliases are rejected before writes", () => {
  const f = fixture();
  assert.throws(() => planSeparateInstallation(f.original, f.original, f.original), { code: "INSTALLATION_SELECTION_INVALID" });
  symlinkSync(f.original, f.plan.storage, "dir");
  assert.throws(() => planSeparateInstallation(f.userData, f.original, f.original), { code: "INSTALLATION_SELECTION_INVALID" });
});
test("publication validates success and hash and retains candidate on selector conflict", () => {
  const f = fixture(), r = restored(f.plan);
  assert.throws(() => publishInstallationSelection(r.allocated, { ...r.result, sha256: "b".repeat(64) }), { code: "INSTALLATION_SELECTION_INVALID" });
  assert.equal(existsSync(f.plan.selector), false);
  writeFileSync(f.plan.selector, "changed-selection");
  assert.throws(() => publishInstallationSelection(r.allocated, r.result), { code: "INSTALLATION_SELECTION_INVALID" });
  assert.equal(readFileSync(f.plan.selector, "utf8"), "changed-selection");
  assert.equal(existsSync(r.result.receipt), true);
  assert.equal(existsSync(f.plan.dataDirectory), true);
});
test("a selected target without its review barrier cannot start as an empty profile", () => {
  const f = fixture(), r = restored(f.plan); publishInstallationSelection(r.allocated, r.result);
  rmSync(path.join(f.plan.dataDirectory, "restore-review.json"));
  assert.throws(() => resolveInstallationSelection(f.userData, f.original), { code: "INSTALLATION_SELECTION_INVALID" });
});
test("strict selector errors reject unknown fields without exposing private bytes", () => {
  const f = fixture(), r = restored(f.plan); publishInstallationSelection(r.allocated, r.result);
  const valid = JSON.parse(readFileSync(f.plan.selector, "utf8"));
  for (const value of [null, { ...valid, arbitraryPath: "PRIVATE_SELECTOR_CANARY" }, { ...valid, version: 2 }, { ...valid, id: "../outside" }]) {
    writeFileSync(f.plan.selector, JSON.stringify(value));
    assert.throws(() => resolveInstallationSelection(f.userData, f.original), error => error.code === "INSTALLATION_SELECTION_INVALID" && !String(error).includes("PRIVATE_SELECTOR_CANARY"));
  }
});

// ── the sign-in entry of a separately restored installation ──────────────────────────────────────────────────────────────
// Real pieces throughout: main.mjs's registration and startup block, the entry createBackgroundLogin writes, and the selection of the next start.
const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
/** From the line that holds `from` up to `to`. */
const between = (from, to) => { const at = main.indexOf(from), start = main.lastIndexOf("\n", at) + 1, end = main.indexOf(to, at); assert.ok(at >= 0 && end > at, from); return main.slice(start, end); };
function machine(f) {
  let items = [];
  const app = { isPackaged: true, getPath: name => name === "home" ? f.root : f.userData, setPath() {}, setAppLogsPath() {},
    getLoginItemSettings: () => ({ launchItems: items }),
    setLoginItemSettings: value => { items = items.filter(item => item.name !== value.name); if (value.openAtLogin) items.push({ name: value.name, path: value.path, args: value.args.slice(1), scope: "user", enabled: value.enabled }); } };
  const executable = "C:\\Murage\\Murage.exe";
  /** One start of the installed app: the startup block, the folder it opens, and the sign-in entry it keeps. */
  async function start(argv = [], env = {}) {
    const launch = { platform: "win32", argv: ["Murage", ...argv], env: { ...env, APPIMAGE: executable } };
    const loginCopyDir = new Function("app", "process", "fs", "path", "background",
      `const {applyLoginProfileArguments,settleLoginProfile}=background;${between("applyLoginProfileArguments(process.argv,process.env)", "const { desktopCapabilities")};return typeof loginCopyDir==="undefined"?null:loginCopyDir;`)(app, launch, fs, path, background);
    const requested = dataDirLeasePaths(launch.env.MURAGE_DATA_DIR ?? path.join(f.root, ".murage")).canonicalDataDir;
    const { dataDirectory } = resolveInstallationSelection(f.userData, requested);
    const login = new Function("app", "process", "fs", "path", "createBackgroundLogin", "recordedPreviousDataRoots", "desktopDataDir", "desktopRequestedDataDir", "loginCopyDir",
      `${between("const profileDir=desktopDataDir??", "  void login.reconcile()")};return login;`)(app, launch, fs, path, background.createBackgroundLogin, () => [], dataDirectory, requested, loginCopyDir);
    await login.reconcile();
    return { opened: dataDirectory, login };
  }
  return { start, entries: () => items.map(item => item.args), register: args => items.push({ name: `Murage-${createHash("sha256").update(args[2]).digest("hex").slice(0, 16)}`, path: executable, args, scope: "user", enabled: true }) };
}
/** What a completed Undo of the separate restore leaves behind (undone()). */
function undo(r) {
  renameSync(r.allocated.dataDirectory, `${r.allocated.dataDirectory}-retained`);
  renameSync(r.result.receipt, `${r.result.receipt}.rolled-back`);
}
for (const where of ["the default folder", "a folder of its own"]) test(`sign-in startup of a restored copy (${where}) opens it through its selection, and the original after an Undo`, async () => {
  const f = fixture();
  if (where === "the default folder") { f.original = path.join(f.root, ".murage"); mkdirSync(f.original); f.plan = planSeparateInstallation(f.userData, f.original, f.original); }
  const own = where === "the default folder" ? {} : { MURAGE_DATA_DIR: f.original, MURAGE_USER_DATA: f.userData };
  const r = restored(f.plan); publishInstallationSelection(r.allocated, r.result);
  const pc = machine(f), first = await pc.start([], own);
  assert.equal(first.opened, f.plan.dataDirectory);
  await first.login.write(true);
  assert.equal(first.login.read().openAtLogin, true);
  assert.equal(pc.entries().length, 1);
  const second = await pc.start(pc.entries()[0]);
  assert.equal(second.opened, f.plan.dataDirectory);
  assert.equal(second.login.read().openAtLogin, true);
  undo(r);
  const third = await pc.start(pc.entries()[0]);
  assert.equal(third.opened, dataDirLeasePaths(f.original).canonicalDataDir);
  assert.equal(third.login.read().openAtLogin, true);
});
for (const next of ["signs in", "opens Murage by hand"]) test(`a sign-in entry an earlier version wrote for the copy itself is put right when the owner ${next}`, async () => {
  const f = fixture(); f.original = path.join(f.root, ".murage"); mkdirSync(f.original); f.plan = planSeparateInstallation(f.userData, f.original, f.original);
  const r = restored(f.plan); publishInstallationSelection(r.allocated, r.result);
  const pc = machine(f), old = ["--murage-login", "--murage-data-dir", f.plan.dataDirectory, "--murage-user-data", f.userData];
  pc.register(old);
  const start = await pc.start(next === "signs in" ? old : []);
  assert.equal(start.opened, f.plan.dataDirectory);
  assert.equal(start.login.read().openAtLogin, true);
  assert.deepEqual(pc.entries().map(args => args[2]), [dataDirLeasePaths(f.original).canonicalDataDir]);
});
test("a sign-in entry an earlier version wrote for a copy that was undone since opens the original", async () => {
  const f = fixture(); f.original = path.join(f.root, ".murage"); mkdirSync(f.original); f.plan = planSeparateInstallation(f.userData, f.original, f.original);
  const r = restored(f.plan); publishInstallationSelection(r.allocated, r.result);
  const pc = machine(f), old = ["--murage-login", "--murage-data-dir", f.plan.dataDirectory, "--murage-user-data", f.userData];
  pc.register(old); undo(r);
  const start = await pc.start(old), original = dataDirLeasePaths(f.original).canonicalDataDir;
  assert.equal(start.opened, original);
  assert.deepEqual(pc.entries().map(args => args[2]), [original]);
});

// What sign-in would open for a profile with its own user-data folder, read from the entry each system would hold.
for (const platform of ["darwin", "win32", "linux"]) for (const what of ["a restored copy", "a profile"]) test(`${platform}: ${what} with its own user-data folder never becomes what sign-in opens, unless the entry carries that folder`, async () => {
  const f = fixture(), standard = path.join(f.root, "standard"), made = path.join(f.root, ".murage"), autostart = path.join(f.root, "config", "autostart");
  mkdirSync(standard); mkdirSync(made);
  const root = dataDirLeasePaths(made).canonicalDataDir; // as the app spells it: on Windows the long name in small letters
  let kept = root;
  if (what === "a restored copy") { const r = restored(planSeparateInstallation(f.userData, root, root)); publishInstallationSelection(r.allocated, r.result); kept = r.allocated.dataDirectory; }
  let native = []; // what the system holds: Mac one switch without arguments, Windows named commands
  const executable = platform === "win32" ? "C:\\Murage\\Murage.exe" : "/opt/Murage/murage";
  async function start(argv = [], env = {}) {
    const paths = { home: path.dirname(root), userData: standard, exe: executable };
    const app = { isPackaged: true, getPath: name => paths[name], setPath: (name, value) => { paths[name] = value; }, setAppLogsPath() {},
      getLoginItemSettings: () => platform === "darwin" ? { openAtLogin: native.length > 0 } : { launchItems: native },
      setLoginItemSettings: value => { native = native.filter(item => item.name !== value.name); if (value.openAtLogin) native.push({ name: value.name, path: value.path, args: value.args?.slice(1) ?? [], scope: "user", enabled: true }); } };
    const launch = { platform, argv: ["Murage", ...argv], env: { ...env, APPIMAGE: executable, XDG_CONFIG_HOME: path.join(f.root, "config") } };
    const loginCopyDir = new Function("app", "process", "fs", "path", "background",
      `const {applyLoginProfileArguments,settleLoginProfile}=background;${between("applyLoginProfileArguments(process.argv,process.env)", "const { desktopCapabilities")};return loginCopyDir;`)(app, launch, fs, path, background);
    const requested = dataDirLeasePaths(launch.env.MURAGE_DATA_DIR ?? root).canonicalDataDir;
    const { dataDirectory } = resolveInstallationSelection(paths.userData, requested);
    const login = new Function("app", "process", "fs", "path", "createBackgroundLogin", "recordedPreviousDataRoots", "desktopDataDir", "desktopRequestedDataDir", "loginCopyDir",
      `${between("const profileDir=desktopDataDir??", "  void login.reconcile()")};return login;`)(app, launch, fs, path, background.createBackgroundLogin, () => [], dataDirectory, requested, loginCopyDir);
    await login.reconcile();
    return { opened: [paths.userData, dataDirectory], login };
  }
  /** Signs in: every entry the system holds, started as the system would. */
  async function signIn() {
    const commands = platform !== "linux" ? native.map(item => item.args)
      : existsSync(autostart) ? fs.readdirSync(autostart).map(name => [...readFileSync(path.join(autostart, name), "utf8").match(/^Exec=(.*)$/m)[1].matchAll(/"([^"]*)"/g)].slice(1).map(match => match[1])) : [];
    return Promise.all(commands.map(async argv => (await start(argv)).opened));
  }
  const ordinary = [standard, root], own = [f.userData, kept], ownEnv = { MURAGE_DATA_DIR: root, MURAGE_USER_DATA: f.userData };
  const profile = await start([], ownEnv);
  assert.deepEqual(profile.opened, own);
  // turned on in the profile itself: refused, or an entry that opens this very profile
  if (platform === "darwin") { assert.equal(profile.login.read().supported, false); await assert.rejects(profile.login.write(true)); assert.deepEqual(await signIn(), []); }
  else { await profile.login.write(true); assert.equal(profile.login.read().openAtLogin, true); assert.deepEqual(await signIn(), [own]); }
  // turned on in the ordinary installation: that is what opens, and the profile does not call it its own
  const usual = await start(); await usual.login.write(true);
  assert.equal(usual.login.read().openAtLogin, true); assert.deepEqual(await signIn(), [ordinary]);
  assert.equal((await start([], ownEnv)).login.read().openAtLogin, false);
});
