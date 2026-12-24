// Stage Google's official Android Platform Tools beside the packaged app so
// USB phone support works on a clean machine without Homebrew or an SDK.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import { cacheFileFor } from "./download-retry.mjs";
import { BUILD_INPUTS, fetchBuildInput } from "./fetch-build-input.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const platformNames = { darwin: "darwin", linux: "linux", win32: "win32" };
const platform = platformNames[process.platform];
if (!platform) throw new Error(`Android Platform Tools are unsupported on ${process.platform}`);

const finalDir = join(root, "dist-native", "android-platform-tools", platform);
const override = process.env.MURAGE_ANDROID_PLATFORM_TOOLS_SOURCE;
const temporary = mkdtempSync(join(tmpdir(), "murage-android-tools-"));
const staged = join(temporary, platform);

try {
  if (override) {
    if (!existsSync(join(override, process.platform === "win32" ? "adb.exe" : "adb"))) {
      throw new Error(`MURAGE_ANDROID_PLATFORM_TOOLS_SOURCE has no adb: ${override}`);
    }
    cpSync(override, staged, { recursive: true });
  } else {
    // Platform Tools 37.0.3, including Google's "win" archive spelling.
    const pin = BUILD_INPUTS[{ darwin: "D074", linux: "D075", win32: "D076" }[process.platform]];
    const url = pin.urls[0];
    // The release staged this archive in the tool cache (scripts/mac-build-inputs.mjs). Any other bytes are a miss.
    const cached = cacheFileFor(pin.sha256);
    let bytes = cached && existsSync(cached) ? readFileSync(cached) : null;
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== pin.sha256) {
      const response = await fetchBuildInput(url, pin);
      if (!response.ok) throw new Error(`could not download Android Platform Tools: HTTP ${response.status}`);
      bytes = Buffer.from(await response.arrayBuffer());
    }
    const zip = join(temporary, basename(new URL(url).pathname));
    writeFileSync(zip, bytes);
    const extraction = join(temporary, "extracted");
    mkdirSync(extraction);
    // A bare "tar" is Windows' bundled bsdtar (zip-capable) in cmd/PowerShell
    // but git-bash puts GNU tar (cannot read .zip) ahead of it on PATH, so
    // name the System32 binary absolutely — it extracts zips and understands
    // C:\ paths from any shell. unzip is the fallback for the rare Windows
    // without System32 tar, and the norm everywhere else.
    const systemTar = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    const extractors = process.platform === "win32"
      ? [[systemTar, ["-xf", zip, "-C", extraction]], ["unzip", ["-q", zip, "-d", extraction]]]
      : [["unzip", ["-q", zip, "-d", extraction]]];
    // spawnSync leaves stdout/stderr undefined when the binary itself is
    // missing (ENOENT) — report result.error instead of crashing on .trim().
    const describeFailure = (r) => r.error?.message ?? (`${r.stderr || r.stdout || ""}`.trim() || `exit status ${r.status}`);
    let result;
    for (const [command, args] of extractors) {
      result = spawnSync(command, args, { encoding: "utf8" });
      if (result.status === 0) break;
      console.error(`${command} failed: ${describeFailure(result)} — trying next`);
    }
    if (result.status !== 0) throw new Error(`could not extract Android Platform Tools: ${describeFailure(result)}`);
    cpSync(join(extraction, "platform-tools"), staged, { recursive: true });
  }

  const adb = join(staged, process.platform === "win32" ? "adb.exe" : "adb");
  if (!existsSync(adb)) throw new Error("Downloaded Android Platform Tools do not contain adb");
  mkdirSync(dirname(finalDir), { recursive: true });
  safeWipeSync(finalDir, { within: root });
  cpSync(staged, finalDir, { recursive: true });
  console.log(`staged Android Platform Tools at ${finalDir}`);
} finally {
  safeWipeSync(temporary);
}
