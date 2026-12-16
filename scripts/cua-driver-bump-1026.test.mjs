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

// q1026-dep-cua: cua-driver 0.69.2 -> 0.73.3 (r2) -> 0.73.7 (r3, npm latest). Each witness feeds the REAL upstream 0.73.7 release bytes through the
// production staging / handshake code and checks that what Murage bundles and accepts is that release.
// UPSTREAM is what trycua published for cua-driver-rs-v0.73.7 (source commit fb3fb6b9a0), read from the release's
// checksums.txt and from the members of the archives it names, never from Murage's own pins.
// The archives are not in the repo: they come from MURAGE_PIN_FIXTURE_DIR (cached by sha256), else they are fetched
// once from the release URL. With neither, the test fails; it never skips. Tiered nightly (ci/extended-tests.txt) for
// that reason; the network-free W3 handshake witness is electron/cua-linux-runtime-0737.test.mjs (gate).
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE = "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.73.7";
const UPSTREAM = Object.freeze({
  linux: {
    sourceCommit: "fb3fb6b9a05ac64c9a3775e226814aab2718a0c9",
    archive: { name: "cua-driver-rs-0.73.7-linux-x86_64-binary.tar.gz", sha256: "dd1fe766084961b7b13117b87321d7fc501ace870eb2d50330ef94921ba1081e" },
    driver: "e27a60e854946d242adb176f249929ba142d81dfbfeb434aee0248927b50cd25",
    cursorTheme: "6f4e6ca429c83a14c4ca8354566eb3a0bd8562339167779ef552977b895da574",
  },
  windows: {
    archive: { name: "cua-driver-rs-0.73.7-windows-x86_64-binary.zip", sha256: "6c631eabe1504c613d16567a2df245c441a7f37f11ca7818416e5085f9b2d8c3" },
    driver: "343d6e7667e2851e3c914c43bbdc9589220c9369e686665595c49f868e185042",
    cursorTheme: "ba595af1c7659664806e1f2fcd39518eea0cac88675852c81059f9e93a568131",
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
  try { response = await fetch(`${RELEASE}/${name}`, { redirect: "follow" }); }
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

describe("q1026-dep-cua: the 0.73.7 release is what Murage bundles and accepts", () => {
  // W1 Linux: the .deb/AppImage stage (prepare-cua-linux.mjs -> stageLinuxCua, the whole path: verify, extract, write,
  // licenses, release.json, then validateStagedRuntime runs the staged `cua-driver --version`) from the real 0.73.7
  // archive. The --version run needs libX11/libXi/libxkbcommon (0.55.0 links the same three), so this runs on a desktop
  // image (nightly tier), not the bare node gate image.
  // Linux x64 only: the stage runs the Linux executable. W2 is platform-free and runs on every nightly OS.
  it.runIf(process.platform === "linux" && process.arch === "x64")("W1 Linux staging of the real 0.73.7 archive bundles exactly its driver and cursor theme", async () => {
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
    expect(outcome).toEqual({ version: "0.73.7", sourceCommit: UPSTREAM.linux.sourceCommit, driver: UPSTREAM.linux.driver, cursorTheme: UPSTREAM.linux.cursorTheme });
  });

  // W2 Windows: the NSIS stage (prepare-cua-windows.mjs) from the real 0.73.7 zip, the pins the server checks before it
  // mounts the driver (shared/cua-driver-windows-pins.mjs) name those same staged bytes, and the Windows runtime's own
  // daemon gate (electron/cua-windows-runtime.cjs DRIVER_VERSION) expects that release.
  it("W2 Windows staging of the real 0.73.7 zip stages its two members and the runtime pins name them", async () => {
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
        runtimePins: { version: windowsPins.WINDOWS_DRIVER_VERSION, driver: windowsPins.WINDOWS_DRIVER_SHA256, cursorTheme: windowsPins.WINDOWS_CURSOR_SHA256 },
        runtimeGate: require("../electron/cua-windows-runtime.cjs").DRIVER_VERSION,
      };
    }));
    expect(outcome).toEqual({
      staged: ["cua-driver.exe", "cua-cursor-theme.exe"],
      driver: UPSTREAM.windows.driver,
      cursorTheme: UPSTREAM.windows.cursorTheme,
      runtimePins: { version: "0.73.7", driver: UPSTREAM.windows.driver, cursorTheme: UPSTREAM.windows.cursorTheme },
      runtimeGate: "0.73.7",
    });
  });
});
