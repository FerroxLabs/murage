import { execFileSync, spawnSync } from "node:child_process";
import { createWriteStream, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ZipFile } from "yazl";

const scripts = "apps/mobile/scripts";
const check = `${scripts}/check-android-native-libs.sh`;
const dex = { "classes.dex": "code" };
const native = { ...dex, "lib/arm64-v8a/libsample.so": "library" };
let dir;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "android-package-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function archive(entries) {
  const file = join(dir, "package.apk");
  const zip = new ZipFile();
  for (const [name, data] of Object.entries(entries)) zip.addBuffer(Buffer.from(data), name);
  zip.end();
  await pipeline(zip.outputStream, createWriteStream(file));
  return file;
}

it.each([
  ["native library", native, 1, "lib/arm64-v8a/libsample.so"],
  ["clean", dex, 0, "ok:"],
  ["excluded loader", { "classes.dex": "code\0datastore_shared_counter" }, 1, "app code names"],
  ["missing dex", { "assets/data": "data" }, 2, "no dex"],
])("checks a package with %s", async (_, entries, status, message) => {
  const file = await archive(entries);
  const result = spawnSync("bash", ["-c", 'exec "$@"', "_", check, file], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(status);
  expect(status ? result.stderr : result.stdout).toContain(message);
});

it("tracks the checker as executable", () => {
  const entry = execFileSync("git", ["ls-files", "-s", "--", check], { encoding: "utf8" });
  expect(entry).toMatch(/^100755 /);
});

it.each([
  ["release", "apk", 1, native],
  ["release", "apk", 0, dex],
  ["bundle", "aab", 1, native],
  ["bundle", "aab", 0, dex],
])("%s checks the copied %s and exits %i", async (command, ext, status, entries) => {
  // Run the real release script and checker. Only the transport is local.
  symlinkSync(resolve(scripts), join(dir, "scripts"));
  mkdirSync(join(dir, "node_modules/sample/capacitor"), { recursive: true });
  const assets = join(dir, "android/app/src/main/assets");
  mkdirSync(assets, { recursive: true });
  writeFileSync(join(assets, "capacitor.config.json"), '{"plugins":{"CapacitorCookies":{"enabled":false}}}');
  writeFileSync(join(dir, "android/capacitor.settings.gradle"), "new File('../node_modules/sample/capacitor')");
  for (const tool of ["ssh", "rsync"]) symlinkSync("/bin/true", join(dir, tool));
  writeFileSync(join(dir, "scp"), '#!/bin/sh\ncp "$PACKAGE" "$2"\n', { mode: 0o755 });
  const result = spawnSync(join(dir, "scripts/android-hetzner.sh"), [command], {
    encoding: "utf8",
    env: { ...process.env, HOME: dir, PATH: `${dir}:${process.env.PATH}`, PACKAGE: await archive(entries) },
  });
  const file = join(dir, `build/app-release.${ext}`);
  expect(result.status, result.stderr).toBe(status);
  expect(status ? result.stderr : result.stdout).toContain(`${status ? "native libraries in" : "ok: no native libraries in"} ${file}`);
});

it("excludes the unused counter from Android JNI libraries", () => {
  const gradle = readFileSync("apps/mobile/android/app/build.gradle", "utf8");
  expect(gradle).toMatch(/packagingOptions\s*\{\s*jniLibs\s*\{\s*excludes\s*\+=\s*\['\*\*\/libdatastore_shared_counter\.so'\]/);
});
