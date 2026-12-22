// SPDX-License-Identifier: Apache-2.0
// SR12 (SWEEP-bricking-1210, MAIN-RULING 2026-12-10 part 2a): a newer build that adds a key to the data-folder lock record bricked a rollback,
// because this build read any extra key as a broken lock (LEASE_INVALID) and refused every start for good. A version 1 record whose known keys
// all validate is now an owner record whatever extra keys it carries; its holder is still proven alive or gone by the existing pid, boot and
// alive-file checks. Every other record (another version, a known key wrong, a recovery claim's targetToken on an owner path) still refuses.
// Driven through the real acquireDataDirLease, one row per place an owner record is read (primary lock, child lock, recovery claim).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { acquireDataDirLease, dataDirLeasePaths } from "./data-dir-lease.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const roots = [];
// A record naming a live process is removed first: the fixture cleanup refuses a folder whose lock names another live process.
const live = [];
test.afterEach(() => { for (const path of live.splice(0)) rmSync(path, { force: true }); });
test.after(() => { for (const root of roots.splice(0)) safeWipeSync(root); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "murage-lease-extra-"));
  roots.push(root);
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  return { dataDir, ...dataDirLeasePaths(dataDir) };
}
async function deadPid() {
  const child = spawn(process.execPath, ["--eval", "process.exit(0)"], { windowsHide: true, stdio: "ignore" });
  const pid = child.pid;
  await new Promise((resolve) => child.once("close", resolve));
  return pid;
}
// A live process on this machine that is not this one (the runner that started this file).
const LIVE_OTHER_PID = process.ppid;
const NEWER = { leaseFormat: "next", holderLabel: { kind: "app" } };
const record = (pid, extra = {}) => ({ version: 1, pid, host: hostname(), token: randomUUID(), createdAt: Date.now() - 1000, ...extra });
const writeRecord = (path, value) => writeFileSync(path, `${JSON.stringify(value)}\n`, { mode: 0o600 });
const outcome = (dataDir) => {
  try { acquireDataDirLease(dataDir).release(); return "acquired"; } catch (error) { return error.code ?? String(error); }
};

test("a lock left by a dead holder of a newer build, with keys this build does not know, is retired and the start goes on", async () => {
  const f = fixture();
  writeRecord(f.leasePath, record(await deadPid(), NEWER));
  assert.equal(outcome(f.dataDir), "acquired");
});

test("a live holder of a newer build, with keys this build does not know, still keeps the data folder to itself", () => {
  const f = fixture();
  const planted = record(LIVE_OTHER_PID, NEWER);
  writeRecord(f.leasePath, planted);
  live.push(f.leasePath);
  assert.equal(outcome(f.dataDir), "LEASE_BUSY");
  assert.deepEqual(JSON.parse(readFileSync(f.leasePath, "utf8")), planted);
});

test("a live child of a newer build, with keys this build does not know, still keeps the data folder to itself", () => {
  const f = fixture();
  writeRecord(f.childLeasePath, record(LIVE_OTHER_PID, NEWER));
  live.push(f.childLeasePath);
  assert.equal(outcome(f.dataDir), "LEASE_CHILD_BUSY");
});

test("a live recovery claim of a newer build, with keys this build does not know, still holds the recovery", async () => {
  const f = fixture();
  const stale = record(await deadPid());
  writeRecord(f.leasePath, stale);
  const claim = `${f.leasePath}.reap-${stale.token}`;
  const planted = record(LIVE_OTHER_PID, { targetToken: stale.token, ...NEWER });
  writeRecord(claim, planted);
  live.push(claim);
  assert.equal(outcome(f.dataDir), "LEASE_RECOVERY_BUSY");
  assert.deepEqual(JSON.parse(readFileSync(claim, "utf8")), planted);
  assert.deepEqual(JSON.parse(readFileSync(f.leasePath, "utf8")), stale);
});

for (const [name, change] of [
  ["another version", (value) => ({ ...value, version: 2 })],
  ["a known key that does not validate", (value) => ({ ...value, host: "" })],
  ["a recovery claim's targetToken on the owner path", (value) => ({ ...value, targetToken: randomUUID() })],
]) {
  test(`a lock record with extra keys and ${name} still refuses and is kept as it is`, async () => {
    const f = fixture();
    const planted = change(record(await deadPid(), NEWER));
    writeRecord(f.leasePath, planted);
    assert.equal(outcome(f.dataDir), "LEASE_INVALID");
    assert.deepEqual(JSON.parse(readFileSync(f.leasePath, "utf8")), planted);
  });
}
