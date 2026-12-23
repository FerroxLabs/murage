// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The cloudflared that package preparation actually stages must carry Cloudflare's
// 2026.11 security fixes (2026.11.0 VULN-170057: Access bypass with matrix parameters;
// 2026.11.2 TUN-11396: golang.org/x/net and x/crypto). Runs the real
// prepareCloudflared() through the content-addressed download cache CI uses, seeded
// offline with the official release assets (MURAGE_CLOUDFLARED_FIXTURE_CACHE: files
// named by their sha256), then asks the staged executable for its own version.
// Nightly/fixture-only: needs a linux-x64 host and the seeded cache.
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CLOUDFLARED_VERSION, prepareCloudflared } from "./prepare-cloudflared.mjs";
import { DOWNLOAD_CACHE_ENV } from "./download-retry.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const fixtureCache = process.env.MURAGE_CLOUDFLARED_FIXTURE_CACHE;
const SECURITY_FLOOR = [2026, 11, 0];
// Engine sweep target (MAIN-RULING :18161 (4)): never stage a release older than 2026.12.0.
const RELEASE_FLOOR = [2026, 12, 0];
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
const atLeast = (version, floor) => {
  for (let i = 0; i < floor.length; i++) if (version[i] !== floor[i]) return version[i] > floor[i];
  return true;
};

describe.skipIf(!fixtureCache || `${process.platform}-${process.arch}` !== "linux-x64")("staged cloudflared", () => {
  it("package preparation stages the pinned official executable, and it reports a release at or above the 2026.11 security floor", async () => {
    const root = mkdtempSync(join(tmpdir(), "murage-cloudflared-stage-"));
    cleanups.push(() => safeWipeSync(root, { maxRetries: 3, retryDelay: 100 }));
    setEnv(DOWNLOAD_CACHE_ENV, fixtureCache);
    setEnv("MURAGE_PACKAGE_MIRROR_BASE", "off");
    setEnv("MURAGE_CLOUDFLARED_ARCHIVE_DIR", undefined);

    await expect(prepareCloudflared({ root, platform: "linux", arch: "x64" })).resolves.toBeUndefined();

    const staged = join(root, "dist-native", "cloudflared", "linux-x64", "cloudflared");
    const probe = spawnSync(staged, ["version"], { encoding: "utf8", timeout: 10_000 });
    const reported = /cloudflared version (\d+)\.(\d+)\.(\d+) /.exec(`${probe.stdout}`)?.slice(1).map(Number) ?? [];
    expect(reported.length === 3 && atLeast(reported, SECURITY_FLOOR), `staged cloudflared said: ${probe.stdout}${probe.stderr}`).toBe(true);
    expect(atLeast(reported, RELEASE_FLOOR), `staged cloudflared ${reported.join(".")} is older than ${RELEASE_FLOOR.join(".")}`).toBe(true);
    expect(reported.join(".")).toBe(CLOUDFLARED_VERSION);
  }, 60_000);
});
