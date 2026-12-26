import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { build } from "esbuild";
import { afterEach, expect, it } from "vitest";
import { createClosedBackupController, closedControlDirectory } from "./backup-closed-controller.mjs";
import { closedInstallationIdentity } from "./backup-closed-profile.mjs";
import { readClosedBackupStage } from "./backup-closed-jobs.mjs";
import { windowsHideImport } from "../shared/win-hide-child-process.mjs";
import { windowsHideBundlePlugin } from "../scripts/windows-hide-bundle-plugin.mjs";

const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
const start = main.indexOf("  // An upgrade brings a new trigger");
const continuation = main.slice(start, main.indexOf("  const choose=", start));
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "murage-restage-"))); roots.push(root);
  const installation = path.join(root, "data"), userData = path.join(root, "user"), executable = path.join(root, "Murage"), triggerSource = path.join(root, "trigger.js");
  for (const directory of [installation, userData]) mkdirSync(directory, { mode: 0o700 });
  writeFileSync(executable, "fixture", { mode: 0o700 });
  writeFileSync(triggerSource, "export const version=1;", { mode: 0o600 });
  const profile = { version: 1, platform: process.platform, owner: { uid: process.getuid() }, requestedRoot: installation, userData, installation, installationIdentity: closedInstallationIdentity(installation), executable };
  let ready = true, registration = null, installs = 0, resolveCheck;
  const scope = {
    closedBackupRequested: false, desktopShutdownStarted: false, desktopRecoveryMode: false,
    desktopDataOwner: {}, installation, ownedDesktopDataDir: () => installation,
    desktopBackupTool: { currentTool: () => ready ? "fixture-tool" : null },
    backupToolCheck: new Promise(resolve => { resolveCheck = resolve; }),
  };
  const provider = { supported: true, read: async () => registration,
    install: async job => { installs++; registration = { jobId: job.jobId, owner: job.owner, files: job.files, registered: true, running: false }; },
    remove: async () => { registration = null; } };
  const controller = createClosedBackupController({ profile: () => profile, triggerSource, provider,
    backupSupported: () => Boolean(!scope.desktopShutdownStarted && scope.desktopDataOwner && scope.desktopBackupTool.currentTool()),
    backup: () => ({ internalStatus: () => ({ enabled: false }) }), confirmInstall: async () => true, volumeProblem: () => null });
  scope.closedBackupController = controller;
  await controller.stage(); await controller.install();
  const stage = () => { const control = closedControlDirectory(installation), pointer = JSON.parse(readFileSync(path.join(control, "closed-job-pointer.json"), "utf8")); return readClosedBackupStage(path.join(control, pointer.directory)); };
  const original = stage().descriptor.triggerSha256;
  writeFileSync(triggerSource, "export const version=2;", { mode: 0o600 });
  ready = false;
  const initialize = vm.runInNewContext(`(async () => {${continuation}})`, scope);
  return { scope, initialize, original, stage, installs: () => installs, settle: (available = true) => { ready = available; resolveCheck(); } };
}

it.skipIf(process.platform === "win32")("restages an outdated registration after slow tool attestation without delaying startup", async () => {
  const f = await fixture();
  await f.initialize();
  expect(f.installs()).toBe(1);
  expect(f.stage().descriptor.triggerSha256).toBe(f.original);
  f.settle(); await f.scope.backupToolCheck;
  expect(f.installs()).toBe(2);
  expect(f.stage().descriptor.triggerSha256).not.toBe(f.original);
});

it.skipIf(process.platform === "win32").each(["shutdown", "owner", "installation", "controller", "unavailable"])("keeps pending restaging bound to tool readiness and ownership: %s", async change => {
  const f = await fixture();
  await f.initialize();
  if (change === "shutdown") f.scope.desktopShutdownStarted = true;
  if (change === "owner") f.scope.desktopDataOwner = {};
  if (change === "installation") f.scope.ownedDesktopDataDir = () => "another-installation";
  if (change === "controller") f.scope.closedBackupController = {};
  f.settle(change !== "unavailable"); await f.scope.backupToolCheck;
  expect(f.installs()).toBe(1);
  expect(f.stage().descriptor.triggerSha256).toBe(f.original);
});

it("joins background restaging before releasing desktop ownership", () => {
  const cleanup = main.slice(main.indexOf("function cleanupDesktopForExit("));
  const join = cleanup.indexOf("await awaitOwnedWork(backupToolCheck,");
  expect(join).toBeGreaterThan(-1);
  // f30368945 (rc10-lease) passes the exited children to release(); match the call, not its argument list.
  const release = cleanup.indexOf("desktopDataOwner.release(");
  expect(release).toBeGreaterThan(-1);
  expect(join).toBeLessThan(release);
});

// The registered job runs the staged trigger from the private control folder, so it is started here from there, with the app's own copy gone.
async function packaged({ consent = true } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "murage-staged-trigger-"))); roots.push(root);
  const installation = path.join(root, "data"), userData = path.join(root, "user"), executable = path.join(root, "Murage"), server = path.join(root, "resources", "server");
  for (const directory of [installation, userData]) mkdirSync(directory, { mode: 0o700 });
  mkdirSync(server, { recursive: true });
  writeFileSync(executable, "fixture", { mode: 0o700 });
  // the shipped bundle: the entry, banner and plugin of scripts/bundle-server.mjs
  await build({ entryPoints: [new URL("../scripts/backup-schedule-trigger.ts", import.meta.url).pathname], bundle: true, platform: "node", target: "node24", format: "esm", outdir: server, logLevel: "silent",
    banner: { js: windowsHideImport + 'import { createRequire as __recoveryRequire } from "node:module"; const require = __recoveryRequire(import.meta.url);' }, plugins: [windowsHideBundlePlugin()] });
  const triggerSource = path.join(server, "backup-schedule-trigger.js");
  const profile = { version: 1, platform: process.platform, owner: { uid: process.getuid() }, requestedRoot: installation, userData, installation, installationIdentity: closedInstallationIdentity(installation), executable };
  const state = { registration: null, installs: 0, schedule: { enabled: consent, closedApp: consent } };
  const start = file => spawnSync(process.execPath, [file, "--murage-backup-descriptor", path.join(root, "none.json"), "--no-sandbox"], { cwd: root, env: { PATH: "/usr/bin:/bin", HOME: root }, encoding: "utf8", timeout: 20_000 });
  const provider = { supported: true, read: async () => state.registration, remove: async () => { state.registration = null; },
    install: async job => { state.installs++;
      // Linux keeps a job only when its command really ran (backup-closed-native.mjs)
      if (state.failures > 0) { state.failures--; throw Object.assign(new Error("fixture"), { code: "CLOSED_NATIVE_JOB_WONT_RUN" }); }
      if (state.proves && start(job.descriptor.triggerEntry).status !== 0) throw Object.assign(new Error("fixture"), { code: "CLOSED_NATIVE_JOB_WONT_RUN" });
      state.registration = { jobId: job.jobId, owner: job.owner, files: job.files, registered: true, running: false }; } };
  // every start of the app makes its own controller (main.mjs)
  const open = () => createClosedBackupController({ profile: () => profile, triggerSource, provider, backupSupported: () => true,
    backup: () => ({ internalStatus: () => ({ enabled: state.schedule.enabled, schedule: { closedApp: state.schedule.closedApp } }) }), confirmInstall: async () => true });
  const controller = open();
  const control = closedControlDirectory(installation);
  const staged = () => readClosedBackupStage(path.join(control, JSON.parse(readFileSync(path.join(control, "closed-job-pointer.json"), "utf8")).directory));
  // what an earlier Murage left: the trigger copied alone, under the digest of the bundle
  const asShippedBefore = async () => {
    await controller.stage();
    const bytes = readFileSync(triggerSource), digest = createHash("sha256").update(bytes).digest("hex"), entry = path.join(control, `closed-trigger-${digest}.mjs`);
    const { stageClosedBackupJob, removeClosedBackupStage } = await import("./backup-closed-jobs.mjs");
    const current = staged(); removeClosedBackupStage(current.directory); rmSync(current.descriptor.triggerEntry);
    for (const name of readdirSync(control)) if (name.startsWith("win-hide-")) rmSync(path.join(control, name));
    writeFileSync(entry, bytes, { mode: 0o600 });
    const old = stageClosedBackupJob({ ...profile, triggerEntry: entry, triggerSha256: digest }, { stagingRoot: control, backupSupported: true });
    expect(start(entry).status, "the earlier copy cannot start").not.toBe(0);
    return old;
  };
  const alone = () => { renameSync(path.join(root, "resources"), path.join(root, "gone")); const ran = start(staged().descriptor.triggerEntry); renameSync(path.join(root, "gone"), path.join(root, "resources")); return ran; };
  return { controller, nextStart: () => open().restageForUpgrade(), provider, state, control, staged, alone, asShippedBefore, triggerSource };
}
const started = ran => ({ status: ran.status, said: ran.stdout.trim(), error: /ERR_[A-Z_]+/.exec(ran.stderr)?.[0] });
const RAN = { status: 0, said: '{"type":"murage:closed-backup-trigger","status":"unavailable"}', error: undefined };

it.skipIf(process.platform === "win32")("the staged closed backup trigger starts from its staged folder alone", async () => {
  const f = await packaged();
  await f.controller.stage();
  expect(started(f.alone())).toEqual(RAN);
}, 60_000);

it.skipIf(process.platform === "win32")("a registered job an earlier Murage staged is replaced at the next start by one that runs", async () => {
  const f = await packaged(), old = await f.asShippedBefore();
  f.state.registration = { jobId: old.jobId, owner: old.owner, files: old.files, registered: true, running: false };
  expect((await f.controller.restageForUpgrade()).state).toBe("installed");
  expect(started(f.alone())).toEqual(RAN);
  // nothing superseded stays behind, and a second start changes nothing
  expect(readdirSync(f.control).filter(name => /^(?:closed-trigger|win-hide)-/.test(name))).toHaveLength(3);
  await f.controller.restageForUpgrade(); expect(f.state.installs).toBe(1);
  // a helper that went missing is put back
  rmSync(path.join(f.control, readdirSync(f.control).find(name => /^win-hide-.*\.cjs$/.test(name))));
  await f.controller.restageForUpgrade();
  expect(started(f.alone())).toEqual(RAN);
}, 60_000);

it.skipIf(process.platform === "win32").each([[true, "installed", 1], [false, "staged", 0]])("a job Linux took down because it could not start is registered again only where the owner's schedule still has it on (%s)", async (consent, state, installs) => {
  const f = await packaged({ consent }); await f.asShippedBefore(); f.state.proves = true;
  expect((await f.controller.restageForUpgrade()).state).toBe(state);
  expect(f.state.installs).toBe(installs);
}, 60_000);

// Linux takes a job down again when its first run fails (backup-closed-native.mjs rollback), for whatever passing reason.
it.skipIf(process.platform === "win32")("a repaired job whose first run failed is tried again once at each later start until it runs", async () => {
  const f = await packaged(); await f.asShippedBefore(); f.state.proves = true; f.state.failures = 2;
  expect(await f.nextStart()).toMatchObject({ state: "staged", blocked: "job-wont-run" });
  expect(f.state).toMatchObject({ installs: 1, registration: null });
  const again = await f.nextStart();
  expect(f.state).toMatchObject({ installs: 2, registration: null });
  expect(again).toMatchObject({ state: "staged", blocked: "job-wont-run" });
  expect((await f.nextStart()).state).toBe("installed");
  expect(f.state.installs).toBe(3);
  expect(started(f.alone())).toEqual(RAN);
  await f.nextStart(); expect(f.state.installs).toBe(3);
}, 60_000);

it.skipIf(process.platform === "win32").each([["daily backups off", { enabled: false }], ["closed-app backup off", { closedApp: false }]])("a repaired job whose first run failed is never tried again for a person who has it off since (%s)", async (_name, off) => {
  const f = await packaged(); await f.asShippedBefore(); f.state.failures = 1;
  await f.nextStart(); expect(f.state.installs).toBe(1);
  Object.assign(f.state.schedule, off);
  for (let start = 0; start < 2; start++) expect((await f.nextStart()).state).toBe("staged");
  expect(f.state).toMatchObject({ installs: 1, registration: null });
}, 60_000);

it.skipIf(process.platform === "win32")("a start that cannot read the registered job leaves it alone", async () => {
  const f = await packaged(); await f.controller.stage(); const job = f.staged(), read = f.provider.read;
  f.state.registration = { jobId: job.jobId, owner: job.owner, files: job.files, registered: true, running: false };
  // the registered job reads this file every minute: it is not taken away and written again
  const written = () => statSync(job.descriptorPath, { bigint: true }).ctimeNs, before = written();
  let unread = 1; f.provider.read = async () => { if (unread-- > 0) throw new Error("fixture"); return read(); };
  expect((await f.nextStart()).state).toBe("installed");
  expect({ installs: f.state.installs, untouched: written() === before }).toEqual({ installs: 0, untouched: true });
}, 60_000);

it.skipIf(process.platform === "win32")("an upgrade that cannot read the registered job keeps the earlier stage until a start that can", async () => {
  const f = await packaged(), old = await f.asShippedBefore(), read = f.provider.read;
  f.state.registration = { jobId: old.jobId, owner: old.owner, files: old.files, registered: true, running: false };
  f.provider.read = async () => { throw new Error("fixture"); };
  await f.nextStart();
  expect(f.staged()).toEqual(old);
  expect(readdirSync(f.control)).toContain(path.basename(old.descriptor.triggerEntry));
  expect(f.state).toMatchObject({ installs: 0, registration: { files: old.files } });
  f.provider.read = read;
  expect((await f.nextStart()).state).toBe("installed");
  expect(f.state.installs).toBe(1);
  expect(started(f.alone())).toEqual(RAN);
}, 60_000);
