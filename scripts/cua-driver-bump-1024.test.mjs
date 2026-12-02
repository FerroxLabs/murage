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

// q1024-bumpcua: cua-driver 0.55.0 -> 0.69.2. Each witness feeds the REAL upstream 0.69.2 release bytes through the
// production staging / handshake code and checks that what Murage bundles and accepts is that release.
// UPSTREAM is what trycua published for cua-driver-rs-v0.69.2 (source commit 49458aa04a), read from the release's
// checksums.txt and from the members of the archives it names, never from Murage's own pins.
// The archives are not in the repo: they come from MURAGE_PIN_FIXTURE_DIR (cached by sha256), else they are fetched
// once from the release URL. With neither, the test fails; it never skips. Tiered nightly (ci/extended-tests.txt) for
// that reason; the network-free W3 handshake witness is electron/cua-linux-runtime-0692.test.mjs (gate).
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELEASE = "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.69.2";
const UPSTREAM = Object.freeze({
  linux: {
    archive: { name: "cua-driver-rs-0.69.2-linux-x86_64-binary.tar.gz", sha256: "a5230c0e2796fe76cc32e039dcf46ddf83f5fc9f3928312a6781a3692db0e7e2" },
    driver: "d88266bf509d8939f4f153b8a4058659bcc914f4865f48719bdf9a45c2132774",
    cursorTheme: "7fafd3d893b1413293030fbc28a967660a2910a2e26aa275029023c623188e7a",
  },
  windows: {
    archive: { name: "cua-driver-rs-0.69.2-windows-x86_64-binary.zip", sha256: "4d433429e7047d0bd9ac27ed4cc08855c6ed4eabc3d48584eb1836739807b459" },
    driver: "47546a4e3f8b3919f4bdbb896082274006fbc8be9ba35dca85a2d841018a72bd",
    cursorTheme: "361f23833f99500ae430dd873b55bd08e8b0e5cd041bf983f97ef86b6ff17bdd",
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

describe("q1024-bumpcua: the 0.69.2 release is what Murage bundles and accepts", () => {
  // W1 Linux: the .deb/AppImage stage (prepare-cua-linux.mjs -> stageLinuxCua, the whole path: verify, extract, write,
  // licenses, release.json, then validateStagedRuntime runs the staged `cua-driver --version`) from the real 0.69.2
  // archive. The --version run needs libX11/libXi/libxkbcommon (0.55.0 links the same three), so this runs on a desktop
  // image (nightly tier), not the bare node gate image.
  // Linux x64 only: the stage runs the Linux executable. W2 is platform-free and runs on every nightly OS.
  it.runIf(process.platform === "linux" && process.arch === "x64")("W1 Linux staging of the real 0.69.2 archive bundles exactly its driver and cursor theme", async () => {
    const archive = await upstreamAsset(UPSTREAM.linux.archive);
    const root = tmp();
    const archivePath = path.join(root, UPSTREAM.linux.archive.name);
    fs.writeFileSync(archivePath, archive);
    fs.mkdirSync(path.join(root, "third_party", "cua-driver"), { recursive: true });
    for (const name of LICENSE_FILES) fs.copyFileSync(path.join(ROOT, "third_party", "cua-driver", name), path.join(root, "third_party", "cua-driver", name));
    const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file) : null);
    const outcome = await outcomeOf(stageLinuxCua({ rootDirectory: root, platform: "linux", arch: "x64", archivePath }).then(({ stageDirectory }) => ({
      version: JSON.parse(read(path.join(stageDirectory, "release.json")) ?? "{}").version ?? null,
      driver: read(path.join(stageDirectory, "cua-driver")) && sha256(read(path.join(stageDirectory, "cua-driver"))),
      cursorTheme: read(path.join(stageDirectory, "cua-cursor-theme")) && sha256(read(path.join(stageDirectory, "cua-cursor-theme"))),
    })));
    expect(outcome).toEqual({ version: "0.69.2", driver: UPSTREAM.linux.driver, cursorTheme: UPSTREAM.linux.cursorTheme });
  });

  // W2 Windows: the NSIS stage (prepare-cua-windows.mjs) from the real 0.69.2 zip, the pins the server checks before it
  // mounts the driver (shared/cua-driver-windows-pins.mjs) name those same staged bytes, and the Windows runtime's own
  // daemon gate (electron/cua-windows-runtime.cjs DRIVER_VERSION) expects that release.
  it("W2 Windows staging of the real 0.69.2 zip stages its two members and the runtime pins name them", async () => {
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
      runtimePins: { version: "0.69.2", driver: UPSTREAM.windows.driver, cursorTheme: UPSTREAM.windows.cursorTheme },
      runtimeGate: "0.69.2",
    });
  });
});
