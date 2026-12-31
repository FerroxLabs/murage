// TTW owns the release assets. The desktop builder owns pinning and signing.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { WINDOWS_DRIVER_UNSIGNED } from "../shared/cua-driver-windows-pins.mjs";
import { verifySignedWindowsPe } from "../shared/windows-signed-pe.mjs";
import { assertAzureSigning } from "./windows-azure-signing.mjs";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const driver = "cua-win32-x64/cua-driver.exe";

function checkedDriver(bytes, name, pin) {
  if (bytes.length !== pin.bytes || sha256(bytes) !== pin.sha256) throw new Error(`${name} failed driver size/sha256 check`);
  return bytes;
}

export function checkedInput(file, pin) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== pin.bytes) throw new Error(`${file} failed driver size/sha256 check`);
  return checkedDriver(readFileSync(file), file, pin);
}

export async function modifiedDriver({ name, pin = WINDOWS_DRIVER_UNSIGNED, archive, offline, extract }) {
  const dir = process.env.MURAGE_CUA_DRIVER_DIR;
  if (dir !== undefined) {
    if (!path.isAbsolute(dir)) throw new Error(`MURAGE_CUA_DRIVER_DIR must contain ${name}`);
    return checkedInput(path.join(dir, name), pin);
  }
  if (offline) throw new Error(`offline staging requires ${name} in MURAGE_CUA_DRIVER_DIR`);
  const { fetchBuildInput } = await import("./fetch-build-input.mjs");
  const url = "https://github.com/FerroxLabs/ttw-releases/releases/download/driver-0.87.0-ttw.7/" + archive.name;
  const response = await fetchBuildInput(url, archive);
  return checkedDriver(extract(Buffer.from(await response.arrayBuffer())), name, pin);
}

// beforePack precedes the package.json transform and ASAR integrity calculation.
export async function signWindowsDriver(packager) {
  const file = path.join(packager.projectDir, "dist-native", driver);
  assertAzureSigning(packager.config);
  checkedInput(file, WINDOWS_DRIVER_UNSIGNED);
  if (await packager.signIf(file) !== true) throw new Error("Windows driver signing did not complete");
  const signed = readFileSync(file);
  verifySignedWindowsPe(signed, WINDOWS_DRIVER_UNSIGNED);
  (packager.config.extraMetadata ??= {}).murageCuaDriverSha256 = sha256(signed);
}

export function verifyPackagedWindowsDriver(resources) {
  const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder/package.json"));
  const asar = createRequire(builder.resolve("app-builder-lib/package.json"))("@electron/asar");
  const archive = path.join(resources, "app.asar");
  asar.uncache(archive);
  const metadata = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"));
  const file = path.join(resources, driver);
  if (!lstatSync(file).isFile()) throw new Error("Windows driver is not a regular file");
  const bytes = readFileSync(file);
  verifySignedWindowsPe(bytes, WINDOWS_DRIVER_UNSIGNED);
  if (sha256(bytes) !== metadata.murageCuaDriverSha256) throw new Error("Packaged Windows driver sha256 mismatch");
  return { file, sha256: metadata.murageCuaDriverSha256 };
}

export function verifyDriverNotices(resources) {
  for (const name of ["LICENSE.md", "THIRD_PARTY_NOTICES.md", "SBOM.cdx.json"]) {
    const expected = readFileSync(new URL("../third_party/cua-driver-modified/" + name, import.meta.url));
    const file = path.join(resources, "licenses/cua-driver", name);
    if (!lstatSync(file).isFile() || !readFileSync(file).equals(expected)) throw new Error("CUA license mismatch: " + name);
  }
}
