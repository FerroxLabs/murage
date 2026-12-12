// q1025-ringwaiver (MAIN-RULING 2026-12-04 :14865): one RING_RULING board line that is Sean's bootstrap yes AND
// names the waiver lifts promote-all's 20 h gate; every other line keeps today's behaviour.
// Entry point: the real CLI `node scripts/release-guard.mjs ring-op`, driven only by the step env release.yml sets
// (RING_OP, RING_VERSION, RING_RULING). The --import fixture swaps the pinned public key for a throwaway one and
// records GitHub/gpg; the env parsing, release-rings.mjs gates and the GitHub writers run unchanged.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { newPrivatePem, openpgpKey, signDetached } from "./release-guard-ringwaiver.fixture.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(ROOT, "scripts", "release-guard-ringwaiver.fixture.mjs");
const GUARD = join(ROOT, "scripts", "release-guard.mjs");
const TMP = mkdtempSync(join(tmpdir(), "ringwaiver-"));
after(() => safeWipeSync(TMP));
const PEM = newPrivatePem();
const KEY = openpgpKey(PEM);
const HOUR = 3_600_000;
const FEEDS = ["latest.yml", "latest-mac.yml", "latest-linux.yml"].map((name) => ({ name, state: "uploaded", digest: `sha256:${"a".repeat(64)}` }));

/** Rings branch at commit1: internal holds 1.0.25 since 1 h ago (the D0 bootstrap day), beta and all hold 1.0.24. */
function github(name, { beta = "1.0.24", betaSince = -48 } = {}) {
  const now = Date.now(), at = (h) => new Date(now + h * HOUR).toISOString();
  const manifest = Buffer.from(JSON.stringify({ schema: 1, seq: 10, issuedAt: at(-1), expiresAt: at(71), rings: {
    internal: { version: "1.0.25", since: at(-1), halted: false },
    beta: { version: beta, since: at(betaSince), halted: false },
    all: { version: "1.0.24", since: at(-96), halted: false } }, kill: [] }));
  const state = { latest: "1.0.24", commits: 1, pending: {}, files: {
    "rings/rings.json": manifest.toString("base64"), "rings/rings.json.asc": Buffer.from(signDetached(manifest, KEY)).toString("base64") },
  releases: {
    "1.0.24": { id: 100, tag_name: "v1.0.24", draft: false, prerelease: false, assets: FEEDS },
    "1.0.25": { id: 101, tag_name: "v1.0.25", draft: false, prerelease: true, assets: FEEDS } } };
  const path = join(TMP, `${name}.json`);
  writeFileSync(path, JSON.stringify(state));
  return path;
}

function ringOp(statePath, ruling) {
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(FIXTURE).href, GUARD, "ring-op"], { cwd: ROOT, encoding: "utf8", timeout: 60_000, env: {
    PATH: process.env.PATH, HOME: TMP, RW_STATE: statePath, RW_PRIVATE_PEM: PEM, GPG_PRIVATE_KEY: "throwaway",
    RING_OP: "promote-all", RING_VERSION: "1.0.25", RING_ARGS: "", RING_RECEIPTS: "", RING_RULING: ruling } });
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const all = JSON.parse(Buffer.from(state.files["rings/rings.json"], "base64").toString("utf8")).rings.all.version;
  return { status: result.status, stderr: result.stderr, latest: state.latest, all, commits: state.commits };
}

const BOOTSTRAP = "MAIN-RULING 2026-12-04T06:00Z SEAN YES rings bootstrap 1.0.25";

test("RW1 a bootstrap-only line on internal's first day is refused by the 20 h gate; GitHub and the manifest stay as they were", () => {
  const run = ringOp(github("rw1"), BOOTSTRAP);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /ring-op refused: internal since .*(later UTC date|needs 20 h)/);
  assert.deepEqual([run.latest, run.all, run.commits], ["1.0.24", "1.0.24", 1]);
});

test("RW2 Sean's bootstrap line that also names the waiver promotes 1.0.25 to all on internal's first day", () => {
  const run = ringOp(github("rw2"), `${BOOTSTRAP} waiver of the 20 h soak`);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual([run.latest, run.all, run.commits], ["1.0.25", "1.0.25", 2], "GitHub latest flipped and the signed manifest names 1.0.25 for all");
});

test("RW3 a waiver without SEAN is refused, as a bootstrap line or as a plain waiver line", () => {
  const bootstrap = ringOp(github("rw3a"), "MAIN-RULING 2026-12-04T06:00Z MAIN YES rings bootstrap 1.0.25 waiver");
  assert.equal(bootstrap.status, 1, bootstrap.stderr);
  assert.match(bootstrap.stderr, /ring-op refused: bootstrap needs a MAIN-RULING \.\.\. SEAN YES rings bootstrap <v> line/);
  assert.deepEqual([bootstrap.latest, bootstrap.all, bootstrap.commits], ["1.0.24", "1.0.24", 1]);
  const plain = ringOp(github("rw3b", { beta: "1.0.25", betaSince: -1 }), "MAIN-RULING 2026-12-04T06:00Z waiver 1.0.25");
  assert.equal(plain.status, 1, plain.stderr);
  assert.match(plain.stderr, /ring-op refused: a waiver is a board line naming SEAN and the version/);
  assert.deepEqual([plain.latest, plain.all, plain.commits], ["1.0.24", "1.0.24", 1]);
});

test("RW4 Sean's plain waiver line (no bootstrap, no word waiver) still lifts beta's day gate", () => {
  const run = ringOp(github("rw4", { beta: "1.0.25", betaSince: -1 }), "MAIN-RULING 2026-12-04T06:00Z SEAN YES hotfix 1.0.25 skips the soak");
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual([run.latest, run.all, run.commits], ["1.0.25", "1.0.25", 2]);
});
