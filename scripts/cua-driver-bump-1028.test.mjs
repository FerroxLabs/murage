import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { LICENSE_FILES, stageLinuxCua } from "./cua-linux-release.mjs";
import { stageWindowsDriver } from "./prepare-cua-windows.mjs";
import * as windowsPins from "../shared/cua-driver-windows-pins.mjs";

// Real Linux 0.84.1, Windows 0.87.0 and Windows fallback 0.73.7 releases through the
// production staging / handshake code and checks that what Murage bundles and accepts is that release.
// UPSTREAM is what trycua published for each target, read from the release's
// checksums.txt and from the members of the archives it names, never from Murage's own pins.
// The archives are not in the repo: they come from MURAGE_PIN_FIXTURE_DIR (cached by sha256), else they are fetched
// once from the release URL. With neither, the test fails; it never skips. Tiered nightly (ci/extended-tests.txt) for
// that reason; the network-free W3 handshake witness is electron/cua-linux-runtime-0841.test.mjs (gate).
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE = "https://github.com/trycua/cua/releases/download/cua-driver-rs-v";
const UPSTREAM = Object.freeze({
  linux: {
    sourceCommit: "7146d0d8ae3869bc5ddff8738603231f3a50bcbc",
    archive: { name: "cua-driver-rs-0.84.1-linux-x86_64-binary.tar.gz", sha256: "264a2e629ecb3d3b5217d361f604f043cba6883fafc439c0deb0a02d48b40a3a" },
    driver: "a2c1c2de1b92851b8a90d68b5a36c6731638a1ce0b6b6557e81b4b77a7112e23",
    cursorTheme: "833c6c4f51995e54a232c71776222f938da0681ad952c32dd3f83cc7ddb81b29",
  },
  windows: {
    archive: { name: "cua-driver-rs-0.87.0-windows-x86_64-binary.zip", sha256: "5a0ceb799f8d7660f9479e47ade86c0c8b255886147d075bcec2581b87d63f78" },
    driver: "4b90fd6bd42090d3fe168d0f9831f43144c51302d6c60ddf6b0054be649f9d57",
    cursorTheme: null,
  },
});

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const cacheDir = path.resolve(process.env.MURAGE_PIN_FIXTURE_DIR || path.join(ROOT, "node_modules", ".cache", "cua-pin-fixtures"));

async function upstreamAsset({ name, sha256: expected }) {
  const cached = path.join(cacheDir, expected);
  if (fs.existsSync(cached)) {
    const bytes = fs.readFileSync(cached);
    if (sha256(bytes) !== expected) throw new Error(`cached ${name} in ${cacheDir} is not the upstream bytes`);
    return bytes;
  }
  let response;
  try { response = await fetch(`${RELEASE}${name.split('-')[3]}/${name}`, { redirect: "follow" }); }
  catch (error) { throw new Error(`${name} is not cached in ${cacheDir} as ${expected} and could not be fetched (${error.message})`); }
  if (!response.ok) throw new Error(`${name} download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (sha256(bytes) !== expected) throw new Error(`downloaded ${name} is not the upstream bytes`);
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cached, bytes);
  return bytes;
}

const cleanups = [];
afterEach(() => { for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "murage-cua-bump-")); cleanups.push(dir); return dir; };
const outcomeOf = (promise) => promise.then((value) => value, (error) => ({ error: error.message }));

describe("the pinned releases are what Murage bundles and accepts", () => {
  // W1 Linux: the .deb/AppImage stage (prepare-cua-linux.mjs -> stageLinuxCua, the whole path: verify, extract, write,
  // licenses, release.json, then validateStagedRuntime runs the staged `cua-driver --version`) from the real 0.84.1
  // archive. The --version run needs libX11/libXi/libxkbcommon (0.55.0 links the same three), so this runs on a desktop
  // image (nightly tier), not the bare node gate image.
  // Linux x64 only: the stage runs the Linux executable. W2 is platform-free and runs on every nightly OS.
  it.runIf(process.platform === "linux" && process.arch === "x64")("W1 Linux staging of the real 0.84.1 archive bundles exactly its driver and cursor theme", async () => {
    const archive = await upstreamAsset(UPSTREAM.linux.archive);
    const root = tmp();
    const archivePath = path.join(root, UPSTREAM.linux.archive.name);
    fs.writeFileSync(archivePath, archive);
    fs.mkdirSync(path.join(root, "third_party", "cua-driver"), { recursive: true });
    for (const name of LICENSE_FILES) fs.copyFileSync(path.join(ROOT, "third_party", "cua-driver", name), path.join(root, "third_party", "cua-driver", name));
    const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file) : null);
    const outcome = await outcomeOf(stageLinuxCua({ rootDirectory: root, platform: "linux", arch: "x64", archivePath }).then(({ stageDirectory }) => ({
      version: JSON.parse(read(path.join(stageDirectory, "release.json")) ?? "{}").version ?? null,
      sourceCommit: JSON.parse(read(path.join(stageDirectory, "release.json")) ?? "{}").sourceCommit ?? null,
      driver: read(path.join(stageDirectory, "cua-driver")) && sha256(read(path.join(stageDirectory, "cua-driver"))),
      cursorTheme: read(path.join(stageDirectory, "cua-cursor-theme")) && sha256(read(path.join(stageDirectory, "cua-cursor-theme"))),
    })));
    expect(outcome).toEqual({ version: "0.84.1", sourceCommit: UPSTREAM.linux.sourceCommit, driver: UPSTREAM.linux.driver, cursorTheme: UPSTREAM.linux.cursorTheme });
  });

  // W4 the release's own check (.github/workflows/release.yml runs scripts/verify-linux-package.mjs) on an unpacked app that carries the
  // real staged driver and the shipped licence records. It accepts the whole driver folder and goes on to the next one, which is not there.
  it.runIf(process.platform === "linux" && process.arch === "x64")("W4 the Linux release check accepts the staged 0.84.1 driver and its licence records", async () => {
    const root = tmp();
    const archivePath = path.join(root, UPSTREAM.linux.archive.name);
    fs.writeFileSync(archivePath, await upstreamAsset(UPSTREAM.linux.archive));
    fs.cpSync(path.join(ROOT, "third_party", "cua-driver"), path.join(root, "third_party", "cua-driver"), { recursive: true });
    const { stageDirectory } = await stageLinuxCua({ rootDirectory: root, platform: "linux", arch: "x64", archivePath });
    const release = path.join(root, "release");
    const resources = path.join(release, "linux-unpacked", "resources");
    const facts = fs.readFileSync(path.join(ROOT, "shared", "capability-db.ts"));
    for (const [file, bytes] of [["app.asar", ""], ["ui/index.html", ""], ["server/index.js", facts], ["server/drivers/agents-proxy.js", facts]]) {
      fs.mkdirSync(path.dirname(path.join(resources, file)), { recursive: true });
      fs.writeFileSync(path.join(resources, file), bytes);
    }
    for (const file of ["Murage.AppImage", "Murage.deb", "linux-unpacked/murage"]) fs.writeFileSync(path.join(release, file), "", { mode: 0o755 });
    fs.cpSync(stageDirectory, path.join(resources, "cua-linux-x64"), { recursive: true });
    for (const dir of [path.join(release, "linux-unpacked"), resources]) fs.chmodSync(dir, 0o755);
    const check = spawnSync(process.execPath, [path.join(ROOT, "scripts", "verify-linux-package.mjs"), release], { encoding: "utf8", windowsHide: true });
    expect(/^Error: (.*)$/m.exec(check.stderr)?.[1]).toBe(`[verify-linux-package] expected a real directory: ${path.join(resources, "cloudflared")}`);
  });

  // W2 Windows: the NSIS stage (prepare-cua-windows.mjs) from the real 0.87.0 zip, the pins the server checks before it
  // mounts the driver (shared/cua-driver-windows-pins.mjs) name those same staged bytes, and the Windows runtime's own
  // daemon gate (electron/cua-windows-runtime.cjs DRIVER_VERSION) expects that release.
  it("W2 Windows staging of the real 0.87.0 zip stages only the driver and the runtime pins name them", async () => {
    const zipBytes = await upstreamAsset(UPSTREAM.windows.archive);
    const outDir = path.join(tmp(), "cua-win32-x64");
    const outcome = await outcomeOf(Promise.resolve().then(() => {
      const staged = stageWindowsDriver({ zipBytes, outDir });
      const read = (file) => (fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null);
      const driver = read(path.join(outDir, "cua-driver.exe"));
      const cursorTheme = read(path.join(outDir, "cua-cursor-theme.exe"));
      return {
        staged,
        driver,
        cursorTheme,
        runtimePins: { version: windowsPins.WINDOWS_DRIVER_VERSION, driver: windowsPins.WINDOWS_DRIVER_SHA256, cursorTheme: windowsPins.WINDOWS_CURSOR_SHA256 ?? null },
        runtimeGate: require("../electron/cua-windows-runtime.cjs").DRIVER_VERSION,
      };
    }));
    expect(outcome).toEqual({
      staged: ["cua-driver.exe"],
      driver: UPSTREAM.windows.driver,
      cursorTheme: UPSTREAM.windows.cursorTheme,
      runtimePins: { version: "0.87.0", driver: UPSTREAM.windows.driver, cursorTheme: UPSTREAM.windows.cursorTheme },
      runtimeGate: "0.87.0",
    });
  });

  it("W5 the packaged Windows pair verifies both releases and refuses a changed fallback", async () => {
    const resources = tmp();
    const previous = path.join(resources, "cua-previous-win32-x64");
    const verify = () => spawnSync(process.execPath, [path.join(ROOT, "scripts", "verify-windows-package.mjs"), resources], { encoding: "utf8" }).status;
    for (const [asset, outDir, args] of [
      [UPSTREAM.windows.archive, path.join(resources, "cua-win32-x64"), []],
      [{ name: "cua-driver-rs-0.73.7-windows-x86_64-binary.zip", sha256: "6c631eabe1504c613d16567a2df245c441a7f37f11ca7818416e5085f9b2d8c3" }, previous, ["--previous"]],
    ]) {
      const file = path.join(resources, asset.name);
      fs.writeFileSync(file, await upstreamAsset(asset));
      const result = spawnSync(process.execPath, [path.join(ROOT, "scripts", "prepare-cua-windows.mjs"), ...args, "--offline", file, "--out", outDir], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
    }
    expect(verify()).toBe(0);
    for (const name of ["cua-cursor-theme.exe", "cua-driver.exe"]) {
      const file = path.join(previous, name);
      const bytes = fs.readFileSync(file);
      fs.appendFileSync(file, "changed");
      expect(verify()).toBe(1);
      fs.writeFileSync(file, bytes);
    }
  });
});
