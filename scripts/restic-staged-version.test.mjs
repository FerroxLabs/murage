// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The restic that package preparation actually stages must be the 0.20.0 release
// (restore-side security fixes #22178 and #22180, #22181 restore --delete safety).
// Runs the real stageBackupRestic() through the content-addressed download cache CI
// uses, seeded offline with official release assets (MURAGE_RESTIC_FIXTURE_CACHE:
// files named by their sha256; it may also hold older releases), then asks the
// staged executable for its own version. Every shipped target stages from the same
// cache, so each archive and executable pin is checked against the upstream bytes.
// Nightly/fixture-only: needs a linux-x64 host and the seeded cache.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { stageBackupRestic } from "./prepare-backup-restic.mjs";
import { DOWNLOAD_CACHE_ENV } from "./download-retry.mjs";
import { RESTIC_PINS, RESTIC_VERSION } from "../shared/backup-restic-pin.mjs";
import { normalizedAgePayloadHash } from "../electron/backup-age-attestation.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const fixtureCache = process.env.MURAGE_RESTIC_FIXTURE_CACHE;
// Independent of the pin table: sha256 of the executable inside each v0.20.0 asset
// named in upstream's signed SHA256SUMS (key CF8F 18F2 8445 7597 3F79 D4E1 91A6 868B D3F7 A907).
const UPSTREAM_0_20_0_EXECUTABLES = {
  "darwin-arm64": "9263cc41641f056b32a09ac133974bed8359d3310d2f42f9e9e46b19760d80bf",
  "darwin-x64": "cfa2b8cba3f554fcb70c216fcd2fd39fe62dfbd3927f8daa1cea816f8e3202ed",
  "linux-x64": "c109579d3a1a4d26094bef5400ac5645fceb1043414c05f51b8fb48272001c72",
  "win32-x64": "2683eb2b061f11568b9132ac0242f183ba4b3a0ed7630f1186a57e889c82a0e2",
};
const stagedSha256 = (file) => (typeof file === "string" && existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : `not staged: ${file}`);
const repository = fileURLToPath(new URL("../", import.meta.url));
const saved = {};
const cleanups = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
function setEnv(name, value) {
  if (!(name in saved)) saved[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
function stagingRoot() {
  const root = mkdtempSync(join(tmpdir(), "murage-restic-stage-"));
  cleanups.push(() => safeWipeSync(root, { maxRetries: 3, retryDelay: 100 }));
  mkdirSync(join(root, "third_party", "restic"), { recursive: true });
  copyFileSync(join(repository, "third_party", "restic", "LICENSE"), join(root, "third_party", "restic", "LICENSE"));
  setEnv(DOWNLOAD_CACHE_ENV, fixtureCache);
  setEnv("MURAGE_PACKAGE_MIRROR_BASE", "off");
  return root;
}

describe.skipIf(!fixtureCache || `${process.platform}-${process.arch}` !== "linux-x64")("staged restic", () => {
  it("package preparation stages the pinned official linux-x64 executable, and it reports restic 0.20.0", async () => {
    const root = stagingRoot();
    const staged = await stageBackupRestic({ root, target: "linux-x64" });
    const probe = spawnSync(staged ?? join(root, "missing"), ["version"], { encoding: "utf8", timeout: 10_000 });
    expect(`${probe.stdout}`, `staged restic said: ${probe.stdout}${probe.stderr}`).toMatch(/^restic 0\.20\.0 compiled with go\S+ on linux\/amd64\n$/);
    expect(/^restic (\S+) /.exec(`${probe.stdout}`)?.[1]).toBe(RESTIC_VERSION);
  }, 60_000);

  it("every shipped target stages the official 0.20.0 executable, and the darwin-arm64 payload pin matches", async () => {
    const root = stagingRoot();
    const staged = {};
    for (const target of Object.keys(RESTIC_PINS)) staged[target] = await stageBackupRestic({ root, target }).catch((error) => error.message);
    expect(Object.fromEntries(Object.keys(RESTIC_PINS).map((target) => [target, stagedSha256(staged[target])]))).toEqual(UPSTREAM_0_20_0_EXECUTABLES);
    expect(normalizedAgePayloadHash(readFileSync(staged["darwin-arm64"]))).toBe(RESTIC_PINS["darwin-arm64"].payloadSha256);
  }, 60_000);
});
