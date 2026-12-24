// Electron 45 (from 44) needs macOS 13. A Mac on 12 that is offered this update downloads an app macOS refuses to open, so the
// floor has to ride latest-mac.yml. The feed comes from the real afterAllArtifactBuild hook with the real
// electron-builder.yml, goes through the post-staple refresh, and is judged by the vendored electron-updater's own
// update check (AppUpdater.isUpdateAvailable), which is what an installed Mac runs. That check compares the floor with
// os.release(): the Darwin version on a Mac (macOS 12 = 21.x, macOS 13 = 22.x), the NT version on Windows.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os, { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import writeUpdateFeeds from "./offline-update-metadata.mjs";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const configuration = parse(readFileSync(join(root, "electron-builder.yml"), "utf8"));
const { AppUpdater } = createRequire(import.meta.url)("../electron/vendor/electron-updater.cjs");

function packageRelease(t, version = "1.0.24") {
  const outDir = mkdtempSync(join(tmpdir(), "mac-update-floor-"));
  t.after(() => safeWipeSync(outDir));
  const names = [`Murage-${version}-arm64.dmg`, `Murage-${version}-arm64.zip`, `Murage-${version}-x64.dmg`,
    `Murage-${version}-x64.zip`, `Murage-${version}-setup.exe`, `Murage-${version}-x86_64.AppImage`];
  const artifactPaths = names.map((name) => { const file = join(outDir, name); writeFileSync(file, name); return file; });
  assert.doesNotThrow(() => writeUpdateFeeds({ outDir, artifactPaths, configuration }), "F0 release feeds not written");
  return outDir;
}

// An installed 1.0.23 asking whether the feed is an update for this machine.
async function offered(feedText, osRelease) {
  const updater = Object.create(AppUpdater.prototype);
  Object.assign(updater, {
    currentVersion: "1.0.23", allowDowngrade: false, _logger: { info() {}, warn() {} },
    _isUpdateSupported: (info) => updater.checkIfUpdateSupported(info), _isUserWithinRollout: () => true,
  });
  const release = os.release;
  os.release = () => osRelease;
  try { return await updater.isUpdateAvailable(parse(feedText)); } finally { os.release = release; }
}

test("macOS 12 (Darwin 21) is not offered the Electron 45 update", async (t) => {
  const feed = readFileSync(join(packageRelease(t), "latest-mac.yml"), "utf8");
  assert.equal(await offered(feed, "21.6.0"), false, "F1 macOS 12 offered");
});

test("macOS 13 (Darwin 22) and later are offered it", async (t) => {
  const feed = readFileSync(join(packageRelease(t), "latest-mac.yml"), "utf8");
  assert.deepEqual([await offered(feed, "22.1.0"), await offered(feed, "25.0.0")], [true, true], "F2 macOS 13+ not offered");
});

test("the post-staple feed refresh keeps the floor", async (t) => {
  const outDir = packageRelease(t);
  appendFileSync(join(outDir, "Murage-1.0.24-arm64.zip"), "stapled");
  execFileSync(process.execPath, [join(root, "scripts/regenerate-mac-feed.mjs"), join(outDir, "latest-mac.yml")], { stdio: "pipe" });
  const feed = readFileSync(join(outDir, "latest-mac.yml"), "utf8");
  assert.equal(await offered(feed, "21.6.0"), false, "F3 macOS 12 offered after the staple refresh");
});

test("Windows and Linux feeds carry no Darwin floor", async (t) => {
  const outDir = packageRelease(t);
  const offers = [await offered(readFileSync(join(outDir, "latest.yml"), "utf8"), "10.0.26100"),
    await offered(readFileSync(join(outDir, "latest-linux.yml"), "utf8"), "6.8.0-137-generic")];
  assert.deepEqual(offers, [true, true], "F4 Windows/Linux not offered");
});

test("a Mac feed is refused when the build config names no floor, or one with no exact Darwin form", (t) => {
  const outDir = mkdtempSync(join(tmpdir(), "mac-update-floor-"));
  t.after(() => safeWipeSync(outDir));
  const zip = join(outDir, "Murage-1.0.24-arm64.zip");
  writeFileSync(zip, "zip");
  // 13.3 is Darwin 22.4 (13.0-13.2 would slip through as 22.0.0); 26.0 is Darwin 25, not 35.
  const refused = [{}, { minimumSystemVersion: "13.3" }, { minimumSystemVersion: "26.0" }].map((mac) => {
    try { writeUpdateFeeds({ outDir, artifactPaths: [zip], configuration: { mac } }); return "written"; }
    catch (error) { return /minimumSystemVersion/.test(error.message) ? "refused" : error.message; }
  });
  assert.deepEqual(refused, ["refused", "refused", "refused"], "F5 Mac feed written without an exact macOS floor");
});
