// q1026-dep-small: Chrome headless-shell 158.0.8127.107, Android Platform Tools 37.0.3, OpenCode 1.19.6.
// The pin rows always run. The upstream rows need DEP_SMALL_ARTIFACTS=<dir> holding the published files
// (Chrome for Testing zips, platform-tools zips, the two OpenCode npm tarballs, the four agent-browser
// omb.1 assets); they drive the production verifiers (fetchBuildInput, stageBrowserTarget) on those bytes.
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD_INPUTS, fetchBuildInput } from "./fetch-build-input.mjs";
import { stageBrowserTarget, verifyAssetBytes } from "./prepare-browser.mjs";
import { browserBundlePaths, browserBundleSpec, CHROME_VERSION, SUPPORTED_BROWSER_TARGETS } from "../server/browser-bundle-release.ts";
import { MAC_CHROME_EXECUTABLE_BYTES, verifyMacBrowserImage } from "../server/browser-macos-identity.ts";
import { WINDOWS_BROWSER_IMAGE_PINS, verifyWindowsBrowserImage } from "../server/browser-windows-identity.ts";
import { removeTempDirSync } from "../server/testing/cleanup.ts";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const ART = process.env.DEP_SMALL_ARTIFACTS;
const art = (name) => join(ART, name);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const repo = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });

// [input id, engine, release, the published file for that input]
const ROWS = [
  ["D034", "chrome", "158.0.8127.107", "chrome-headless-shell-mac-arm64.zip"], ["D035", "chrome", "158.0.8127.107", "chrome-headless-shell-mac-x64.zip"],
  ["D036", "chrome", "158.0.8127.107", "chrome-headless-shell-linux64.zip"], ["D037", "chrome", "158.0.8127.107", "chrome-headless-shell-win64.zip"],
  ["D074", "adb", "r37.0.3", "platform-tools_r37.0.3-darwin.zip"], ["D075", "adb", "r37.0.3", "platform-tools_r37.0.3-linux.zip"],
  ["D076", "adb", "r37.0.3", "platform-tools_r37.0.3-win.zip"],
  ["D080", "opencode", "1.19.6", "opencode-ai-1.19.6.tgz"], ["D081", "opencode", "1.19.6", "opencode-linux-x64-1.19.6.tgz"],
];

describe("dep-small engine pins", () => {
  it.each(ROWS)("%s (%s) names %s in every source URL", (id, _engine, version) => {
    const urls = BUILD_INPUTS[id].urls.map(decodeURIComponent);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter(url => !url.includes(`${version}`))).toEqual([]);
  });

  it("every Chrome pin site moves together", () => {
    expect(CHROME_VERSION).toBe("158.0.8127.107");
    expect(JSON.parse(repo("scripts/engine-versions.json")).engines["chrome-headless-shell"].version).toBe(CHROME_VERSION);
    const sac = JSON.parse(repo("scripts/windows-sac-allowlist.json")).files.filter(row => row.component === "chrome-headless-shell");
    expect(sac.length).toBe(4);
    for (const row of sac) {
      expect(row.version).toBe(CHROME_VERSION);
      expect(row.sourceReceiptSha256).toBe(BUILD_INPUTS.D037.sha256);
      expect(row.reason).toContain(`${CHROME_VERSION}, pinned archive ${BUILD_INPUTS.D037.sha256}`);
    }
  });

  it("the OpenCode gate, its fixture and its CI job name the same release", () => {
    const fixture = JSON.parse(repo("server/testing/fixtures/opencode-pinned/version.json"));
    expect(fixture.version).toBe("1.19.6");
    expect(repo(".github/workflows/ci.yml")).toContain(`OpenCode ${fixture.version} engine gate (Ubuntu)`);
    expect(repo("scripts/release-ci-gate.mjs")).toContain(`"OpenCode ${fixture.version} engine gate (Ubuntu)"`);
  });
});

describe.skipIf(!ART)("dep-small upstream bytes through the production verifiers", () => {
  // The published file answers every source URL of its pin, so only the pinned bytes/sha256 decide.
  it.each(ROWS)("%s (%s): fetchBuildInput accepts the published %s bytes", async (id, _engine, _version, file) => {
    expect(existsSync(art(file)), `${file} missing from DEP_SMALL_ARTIFACTS`).toBe(true);
    const pin = BUILD_INPUTS[id];
    const outcome = await fetchBuildInput(pin.urls[0], { ...pin, fetchImpl: async () => new Response(readFileSync(art(file))) })
      .then(r => r.arrayBuffer()).then(b => b.byteLength, error => error.message);
    expect(outcome).toBe(statSync(art(file)).size);
  });

  it.each(SUPPORTED_BROWSER_TARGETS)("stageBrowserTarget(%s) stages Chromium 158.0.8127.107 from the published archive", async (target) => {
    const spec = browserBundleSpec(target);
    expect(() => verifyAssetBytes(readFileSync(art(spec.chrome.asset)), spec.chrome)).not.toThrow();
    const root = mkdtempSync(join(tmpdir(), "dep-small-browser-")); roots.push(root);
    const staged = await stageBrowserTarget(root, target, { cacheDirectory: ART }).catch(error => `REJECTED ${error.message}`);
    expect(staged).toBe(join(root, "dist-native", "browser", target));
    const paths = browserBundlePaths(staged, target);
    expect(JSON.parse(readFileSync(paths.manifest, "utf8")).chrome.version).toBe("158.0.8127.107");
    if (target === "win32-x64") {
      const sac = JSON.parse(repo("scripts/windows-sac-allowlist.json")).files.filter(row => row.component === "chrome-headless-shell");
      const hashes = sac.map(row => [basename(row.path), sha256(readFileSync(join(staged, "chrome", "chrome-headless-shell-win64", basename(row.path))))]);
      expect(hashes).toEqual(sac.map(row => [basename(row.path), row.sha256]));
    }
  }, 300_000);

  // The macOS signature pin and the Windows original-image pin are derived from the executables in the archives.
  const member = (archive, name) => {
    const out = mkdtempSync(join(tmpdir(), "dep-small-exe-")); roots.push(out);
    expect(spawnSync("unzip", ["-q", art(archive), name, "-d", out]).status).toBe(0);
    return readFileSync(join(out, name));
  };
  it("verifyMacBrowserImage admits the published arm64 chrome-headless-shell", () => {
    const exe = member("chrome-headless-shell-mac-arm64.zip", "chrome-headless-shell-mac-arm64/chrome-headless-shell");
    expect([exe.length, verifyMacBrowserImage(exe, "chrome")]).toEqual([MAC_CHROME_EXECUTABLE_BYTES, true]);
  });
  it("verifyWindowsBrowserImage admits the published chrome-headless-shell.exe", () => {
    const exe = member("chrome-headless-shell-win64.zip", "chrome-headless-shell-win64/chrome-headless-shell.exe");
    const outcome = (() => { try { return verifyWindowsBrowserImage(exe, WINDOWS_BROWSER_IMAGE_PINS.chrome); } catch (error) { return error.message; } })();
    expect(outcome).toEqual({ signed: false });
  });

  // prepare-android-tools.mjs end to end (pnpm build:android-tools): the script's own fetch is answered with the published
  // linux zip (no network), then it verifies against D075, extracts, and stages dist-native/android-platform-tools/linux.
  // 7c8042...1f95 is the adb inside Google's platform-tools_r37.0.3-linux.zip (sha1 per repository2-3.xml).
  it.runIf(process.platform === "linux")("prepare-android-tools.mjs stages adb 37.0.3 from the published linux zip", () => {
    const zip = art("platform-tools_r37.0.3-linux.zip");
    expect(existsSync(zip), "platform-tools_r37.0.3-linux.zip missing from DEP_SMALL_ARTIFACTS").toBe(true);
    const root = fileURLToPath(new URL("..", import.meta.url));
    const staged = join(root, "dist-native", "android-platform-tools", "linux", "adb");
    safeWipeSync(dirname(staged), { within: root }); // a stale staging from an earlier run must not answer for this one
    const offline = `data:text/javascript,import{readFileSync}from"node:fs";globalThis.fetch=async()=>new Response(readFileSync(process.env.DEP_SMALL_ADB_ZIP));`;
    const run = spawnSync(process.execPath, ["--import", offline, join(root, "scripts", "prepare-android-tools.mjs")], { cwd: root, encoding: "utf8", env: { ...process.env, DEP_SMALL_ADB_ZIP: zip, MURAGE_ANDROID_PLATFORM_TOOLS_SOURCE: "" } });
    const version = existsSync(staged) ? spawnSync(staged, ["version"], { encoding: "utf8" }).stdout.match(/^Version (\S+)/m)?.[1] : null;
    const staging = { status: run.status, adb: existsSync(staged) ? sha256(readFileSync(staged)) : `not staged: ${run.stderr.match(/^\w*Error: .*$/m)?.[0] ?? run.stderr.trim()}`, version };
    expect(staging).toEqual({ status: 0, adb: "7c8042370cb04ad0f6ead179174d8cc52f119ffbcafdefe6db9a4db49b731f95", version: "37.0.3-16887417" });
  }, 120_000);

  it("the OpenCode fixture digest is the binary inside the pinned D081 tarball", () => {
    const fixture = JSON.parse(repo("server/testing/fixtures/opencode-pinned/version.json"));
    const out = mkdtempSync(join(tmpdir(), "dep-small-opencode-")); roots.push(out);
    expect(spawnSync("tar", ["-xzf", art("opencode-linux-x64-1.19.6.tgz"), "-C", out]).status).toBe(0);
    expect(sha256(readFileSync(join(out, "package", "bin", "opencode")))).toBe(fixture.linuxX64Sha256);
  });
});
