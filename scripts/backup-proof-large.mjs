// Run separately from Vitest. TMPDIR must be on the scratch disk.
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { backupFixture, testAgeKeys } from "../server/testing/backup-fixture.ts";
import { configure, nextStart, restore, schedule } from "../server/testing/backup-proof.mjs";
import { installationRecoveryCommand as recover } from "../server/installation-recovery-command.ts";
import { startServer, healthOk, signalServer, waitExited } from "../server/testing/strict-fs.ts";
import { freePortBlock } from "../server/testing/ports.ts";

const disk = fs.statfsSync(tmpdir());
assert(disk.bavail * disk.bsize > 130 * 1024 ** 3, "allow for scratch copies and shared disk floor");
const age = testAgeKeys().ageExecutable;
const { parent, data, db } = backupFixture();
const root = fs.realpathSync.native(parent);
db.close();
const folder = join(root, "archives"), area = join(root, "destination");
const run = { root, data, folder, area, row: "first", age };
const count = 300000, size = 20000000000;
const buffer = Buffer.alloc(Math.ceil(size / count), 42);
const path = (dir, i) => join(dir, "workspaces", String(Math.floor(i / 1000)), String(i));
const payload = i => {
  buffer.writeUInt32LE(i);
  return buffer.subarray(0, Math.floor(size / count) + Number(i < size % count));
};
let last = performance.now();
function mark(phase, detail = {}) {
  const now = performance.now();
  console.log(JSON.stringify({ phase, elapsedMs: Math.round(now - last), maxRSSKiB: process.resourceUsage().maxRSS, ...detail }));
  last = now;
}
try {
  fs.mkdirSync(folder);
  fs.mkdirSync(area);
  let bytes = 0;
  for (let i = 0; i < count; i++) {
    if (i % 1000 === 0) fs.mkdirSync(join(data, "workspaces", String(i / 1000)));
    const block = payload(i);
    fs.writeFileSync(path(data, i), block);
    bytes += block.length;
  }
  assert.equal(bytes, size);
  mark("seed", { count, bytes });
  await configure(run);
  const { host } = schedule(run);
  await host.runNow((await host.status()).revision);
  await host.resumeOffline();
  host.completeReturn();
  const status = await host.status(), receipt = status.lastVerified;
  assert(receipt && status.file === "there", "verified file required");
  mark("capture", { bytes: receipt.bytes, skipped: status.lastSkipped?.count ?? 0 });
  const result = await restore({ ...run, archive: join(folder, receipt.jobId + ".age"), sha256: receipt.sha256 });
  assert.equal(result.snapshotId, receipt.snapshotId);
  mark("restore");
  const target = await nextStart(run);
  assert.notEqual(target, data, "the restored copy is the next one to open");
  const review = await recover(["review", "--data-dir", target]);
  await recover(["activate", "--data-dir", target, "--review-hash", review.reviewHash, "--acknowledge-notice", "yes"]);
  const port = await freePortBlock([0, 1]);
  const server = startServer(root, port, { NODE_ENV: "test", MURAGE_DATA_DIR: target, TMPDIR: root, TMP: root, TEMP: root,
    ...(process.platform === "win32" ? {} : { NODE_OPTIONS: "--import=" + new URL("../server/testing/backup-proof-preload.mjs", import.meta.url).href }) });
  try { assert(await healthOk(port, server), "open restored workspace"); }
  finally {
    if (server.exited() === undefined) signalServer(server, "SIGTERM");
    assert(await waitExited(server));
  }
  mark("open");
  let missing = 0, changed = 0;
  for (let i = 0; i < count; i++) {
    const file = path(target, i);
    if (!fs.existsSync(file)) missing++;
    else if (!fs.readFileSync(file).equals(payload(i))) changed++;
  }
  mark("compare", { missing, changed });
  assert.equal(missing + changed, 0, "all workspace files restored");
} finally {
  mark("end");
  safeWipeSync(root, { noLinks: true });
}
