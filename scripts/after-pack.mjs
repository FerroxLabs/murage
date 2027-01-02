import { verifyDriverNotices, verifyPackagedWindowsDriver } from "./cua-modified.mjs";
import { assertAzureSigning } from "./windows-azure-signing.mjs";
import { assertSignalPackaging } from "./signal-packaging.mjs";
import { proveAnchoredReadResource } from "./anchored-read-resource.mjs";
import { assertPackagedShell } from "./check-os-shell.mjs";
import { writePackageBuildProvenance } from './package-build-provenance.mjs';
import { assertWindowsGui } from "./check-windows-gui.mjs";
import { writeAppUpdate } from "./offline-update-metadata.mjs";
import { lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { chmod, lstat, open, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateEngineExclusionResource, loadEngineExclusionResource } from "./engine-exclusion-resource.mjs";
import { ADDON_VERSION as ENGINE_EXCLUSION_ADDON_VERSION } from "../server/engine-exclusion.ts";
import { validateNotificationAuthorizationResource } from "./notification-authorization-resource.mjs";
import { LICENSE_FILES, X11_FILES, sha256 } from "./cua-linux-release.mjs";
import {
  executableTarget,
  verifyCloudflaredExecutable,
} from "./prepare-cloudflared.mjs";
import { validatePackagedMemoryModel } from "./stage-memory-model.mjs";
import { validatePackagedProdPin } from "./packaged-prod-pin.mjs";
import { FUIGO_EXECUTABLE_NAMES, HARNESS_RESOURCE_DIRECTORIES } from "../electron/harness-resources.mjs";
import { FUIGO_VERSION, verifyFuigoExecutable } from "./prepare-fuigo.mjs";
import { validateFuigoProbeResources, stampSignedFuigoProbe } from "./fuigo-probe-resources.mjs";
import { assertWindowsNativeImports } from "./windows-native-imports.mjs";
import { verifyBrowserBundle } from "./prepare-browser.mjs";
import { browserBundlePaths } from "../server/browser-bundle-release.ts";
import { nativeAuthenticodeIn, verifyWindowsBrowserImage, verifyWindowsBrowserSignatures, WINDOWS_BROWSER_IMAGE_PINS } from "../server/browser-windows-identity.ts";
import { verifyWindowsBackupTools } from "./prepare-windows-backup-tools.mjs";
import { verifyGepaBundle } from "../server/gepa-resource.ts";
import { removeForeignWindowsAddons } from "./windows-upstream-signing.mjs";

/** Where scripts/build-engine-exclusion.mjs writes each target's addon and its build.json receipt (the folders electron-builder copies from). */
const EXCLUSION_BUILD_ROOT = fileURLToPath(new URL("../dist-native/engine-exclusion/", import.meta.url));

/** Intel Macs ship without a local semantic runtime (README "Current
 * boundaries"): native/gepa/build-mac.py builds only the runner's own arch and
 * the release runner is arm64. The opt-out must be spelled out per target in
 * build metadata, is honoured for darwin-x64 alone, and still refuses a
 * worker tree that reached the package without a pin. The literal lands in
 * the app's package.json, where packagedGepaManifestEnvironment already
 * treats any non-sha256 pin as unpinned, so the app takes its existing
 * "no local semantic runtime" path. */
export const GEPA_MANIFEST_UNAVAILABLE = "unavailable";
export const GEPA_UNAVAILABLE_TARGETS = Object.freeze(["darwin-x64"]);

/** Read-only required-resource gate; final signed-tree pins come from build metadata. */
export function validatePackagedGepa(resources, context) {
  if (!context.packager) return; // Existing partial hook fixtures are not packages.
  const arch = typeof context.arch === "string" ? context.arch : ({ 1: "x64", 3: "arm64" })[context.arch];
  const target = `${context.electronPlatformName}-${arch}`;
  const expected = context.packager.config?.extraMetadata?.murageGepaManifests?.[target];
  if (expected === GEPA_MANIFEST_UNAVAILABLE && GEPA_UNAVAILABLE_TARGETS.includes(target)) {
    if (lstatSync(path.join(resources, "gepa-worker"), { throwIfNoEntry: false })) throw new Error("GEPA_RESOURCE_UNPINNED_BUNDLE_PRESENT");
    return null;
  }
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) throw new Error("GEPA_RESOURCE_BUILD_RECEIPT_REQUIRED");
  try { return verifyGepaBundle(path.join(resources, "gepa-worker"), target, expected); }
  catch (error) { if (error?.code === "ENOENT") throw new Error("GEPA_RESOURCE_UNAVAILABLE"); throw error; }
}

async function requireRealDirectory(directory, mode = 0o755) {
  const details = await lstat(directory);
  if (!details.isDirectory() || details.isSymbolicLink()) {
    throw new Error(`Package resource must be a real directory: ${directory}`);
  }
  if (mode !== undefined) await chmod(directory, mode);
}

async function requireRegularFile(file, mode) {
  const details = await lstat(file);
  if (!details.isFile() || details.isSymbolicLink()) {
    throw new Error(`Package resource must be a regular file: ${file}`);
  }
  if (mode !== undefined) await chmod(file, mode);
}

export async function validatePackagedCage(resources, archValue, required = true) {
  const root = path.join(resources, "cage");
  try { await lstat(root); } catch (error) {
    // Older partial hook fixtures omit native resources; real packages require them.
    if (error?.code === "ENOENT" && !required) return;
    throw error;
  }
  const arch = typeof archValue === "string" ? archValue : ({ 1: "x64", 3: "arm64" })[archValue];
  if (!["x64", "arm64"].includes(arch)) throw new Error("CAGE_RESOURCE_ARCH_UNSUPPORTED");
  await requireRealDirectory(root);
  const manifestFile = path.join(root, "manifest.json");
  await requireRegularFile(manifestFile, 0o644);
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  if (manifest.schema !== 1 || manifest.target !== `linux-${arch}` || manifest.executable !== "bwrap") throw new Error("CAGE_RESOURCE_MANIFEST_MISMATCH");
  for (const [name, expected] of [
    ["bwrap", manifest.binarySha256],
    ["murage-cage.bpf", manifest.filters?.["murage-cage.bpf"]?.sha256],
    ["murage-power.bpf", manifest.filters?.["murage-power.bpf"]?.sha256],
  ]) {
    const file = path.join(root, name);
    await requireRegularFile(file, name === "bwrap" ? 0o755 : 0o644);
    if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)
        || createHash("sha256").update(await readFile(file)).digest("hex") !== expected) throw new Error(`CAGE_RESOURCE_HASH_MISMATCH: ${name}`);
  }
  await requireRegularFile(path.join(root, "COPYING"), 0o644);
}

async function validateCloudflared(resources, platform, required) {
  const root = path.join(resources, "cloudflared");
  try {
    await lstat(root);
  } catch (error) {
    // Unit fixtures for the older CUA-only hook do not carry every packaged
    // resource. A real electron-builder context must fail closed because its
    // copier only warns when an extraResources `from` path is missing.
    if (error?.code === "ENOENT" && !required) return;
    throw error;
  }

  const unixMode = platform === "win32" ? undefined : 0o755;
  await requireRealDirectory(root, unixMode);
  const executable = path.join(root, platform === "win32" ? "cloudflared.exe" : "cloudflared");
  if (JSON.stringify(await readdir(root)) !== JSON.stringify([path.basename(executable)])) {
    throw new Error(`Unexpected entries in packaged cloudflared resource: ${root}`);
  }
  await requireRegularFile(executable, unixMode);
  const target = executableTarget(await readFile(executable));
  const allowed = {
    darwin: new Set(["darwin-arm64", "darwin-x64"]),
    linux: new Set(["linux-x64"]),
    win32: new Set(["win32-x64"]),
  }[platform];
  if (!allowed?.has(target)) {
    throw new Error(`Packaged ${platform} app contains the wrong cloudflared target: ${target}`);
  }
  verifyCloudflaredExecutable(executable, target);

  const licenses = path.join(resources, "licenses");
  await requireRealDirectory(licenses, unixMode);
  await requireRegularFile(
    path.join(licenses, "cloudflared-LICENSE.txt"),
    platform === "win32" ? undefined : 0o644,
  );
  await requireRegularFile(
    path.join(licenses, "cloudflared-README.md"),
    platform === "win32" ? undefined : 0o644,
  );
}

// The bundled Fuigo engine gets the same treatment as cloudflared: the exact
// pinned bytes, the right architecture, an executable bit that survived the
// copy, and its own named license files. A missing or unreadable engine must
// fail the build here rather than ship an app whose engine can never start.
async function validateFuigo(resources, platform, required) {
  const root = path.join(resources, HARNESS_RESOURCE_DIRECTORIES.MURAGE_FUIGO_DIR);
  try {
    await lstat(root);
  } catch (error) {
    // Unit fixtures for the older CUA-only hook do not carry every packaged
    // resource. A real electron-builder context must fail closed because its
    // copier only warns when an extraResources `from` path is missing.
    if (error?.code === "ENOENT" && !required) return;
    throw error;
  }

  const unixMode = platform === "win32" ? undefined : 0o755;
  await requireRealDirectory(root, unixMode);
  const name = FUIGO_EXECUTABLE_NAMES[platform];
  if (!name) throw new Error(`Murage ships no bundled fuigo for ${platform}`);
  const executable = path.join(root, name);
  if (JSON.stringify(await readdir(root)) !== JSON.stringify([path.basename(executable)])) {
    throw new Error(`Unexpected entries in packaged fuigo resource: ${root}`);
  }
  await requireRegularFile(executable, unixMode);
  const target = executableTarget(await readFile(executable));
  const allowed = {
    darwin: new Set(["darwin-arm64", "darwin-x64"]),
    linux: new Set(["linux-x64"]),
    win32: new Set(["win32-x64"]),
  }[platform];
  if (!allowed?.has(target)) {
    throw new Error(`Packaged ${platform} app contains the wrong fuigo target: ${target}`);
  }
  // Byte-for-byte against the pinned digest, before platform signing
  // rewrites the signature — this is the last point the upstream bytes exist
  // unmodified inside the app. The verifier also runs the folder-trust gate
  // for engines the build host can execute.
  verifyFuigoExecutable(executable, target);

  const licenses = path.join(resources, "licenses");
  await requireRealDirectory(licenses, unixMode);
  for (const license of ["fuigo-LICENSE.txt", "fuigo-README.md", "fuigo-THIRD_PARTY_NOTICES.md"]) {
    await requireRegularFile(path.join(licenses, license), platform === "win32" ? undefined : 0o644);
  }
  console.log(`packaged fuigo ${FUIGO_VERSION} verified for ${target}`);
}

/** Chat-image thumbnails (server/image-thumbnail.ts) load sharp from beside
 * Transformers, where stage-memory-runtime.mjs copies it with the native
 * @img/sharp-<platform>-<arch> addon and its libvips. The server serves
 * originals without it, so a package that silently lost it would pass every
 * smoke test and ship full-size photos to phones. It follows the memory
 * runtime's per-arch policy: required wherever ONNX is, and only a warning
 * where ONNX may be absent (darwin-x64), since a missing thumbnailer falls
 * back to originals and must never be what blocks a release. A wrong-arch
 * binary is refused everywhere, as with ONNX. */
const MEMORY_NATIVE_OPTIONAL_TARGETS = new Set(["darwin-x64"]);
function thumbnailMissing(message) {
  return Object.assign(new Error(message), { code: "THUMBNAIL_RUNTIME_MISSING" });
}
const SHARP_LIBVIPS = {
  darwin: arch => [`sharp-libvips-darwin-${arch}`, /^libvips-cpp\.[\d.]+\.dylib$/],
  linux: arch => [`sharp-libvips-linux-${arch}`, /^libvips-cpp\.so\.[\d.]+$/],
  win32: arch => [`sharp-win32-${arch}`, /^libvips-42\.dll$/],
};
async function requireTargetBinary(file, target, recordPath) {
  await requireRegularFile(file);
  const handle = await open(file, "r");
  try {
    const bytes = Buffer.alloc(65536), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const actual = executableTarget(bytes.subarray(0, bytesRead));
    if (actual !== target) throw new Error(`Packaged thumbnail architecture mismatch: ${recordPath} is ${actual}, expected ${target}`);
  } finally { await handle.close(); }
}
export async function validatePackagedThumbnailRuntime(server, manifest, platform, arch, required = !MEMORY_NATIVE_OPTIONAL_TARGETS.has(`${platform}-${arch}`)) {
  try { return { available: true, ...(await checkPackagedSharp(server, manifest, platform, arch)) }; }
  catch (error) {
    if (required || error?.code !== "THUMBNAIL_RUNTIME_MISSING") throw error;
    console.warn(`${error.message}; this package will serve full-size images instead of thumbnails`);
    return { available: false, package: "sharp", missing: error.message };
  }
}
/** Where Node resolves `name` for the staged package at `fromDir`. The runtime tree is hoisted
 * (scripts/stage-hoisted.mjs), so sharp's @img/* binaries sit beside it rather than under it; a nested copy
 * (a version conflict, or an older layout) is found first. Falls back to the nested path for the error text. */
async function stagedDependency(server, fromDir, name) {
  const modules = path.join(server, "node_modules");
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.basename(dir) === "node_modules" ? path.join(dir, name) : path.join(dir, "node_modules", name);
    try { await lstat(path.join(candidate, "package.json")); return candidate; } catch { /* keep walking */ }
    if (dir === modules || path.dirname(dir) === dir) break;
  }
  return path.join(fromDir, "node_modules", name);
}
async function checkPackagedSharp(server, manifest, platform, arch) {
  const target = `${platform}-${arch}`;
  const entries = manifest.packages?.filter(entry => entry.name === "sharp");
  if (!Array.isArray(entries) || entries.length !== 1) throw thumbnailMissing(`Packaged thumbnail runtime is missing for ${target}: sharp is not in the memory runtime manifest`);
  const entry = entries[0];
  if (typeof entry.path !== "string" || path.isAbsolute(entry.path)) throw new Error("Invalid packaged sharp path");
  const packageRoot = path.resolve(server, entry.path), relative = path.relative(server, packageRoot);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Packaged sharp path escapes server resources");
  const packageFile = path.join(packageRoot, "package.json");
  try { await requireRealDirectory(packageRoot, platform === "win32" ? undefined : 0o755); await requireRegularFile(packageFile); }
  catch (error) { if (error?.code === "ENOENT") throw thumbnailMissing(`Packaged thumbnail runtime is missing for ${target}: ${entry.path}`); throw error; }
  const pkg = JSON.parse(await readFile(packageFile, "utf8"));
  if (pkg.name !== "sharp" || pkg.version !== entry.version) throw new Error("Packaged sharp version differs from manifest");
  const record = file => path.relative(server, file).split(path.sep).join("/");
  const files = [];
  // sharp <=0.34 ships sharp-<target>.node; 0.35 versions the file name (sharp-<target>-0.35.5.node).
  const addonDirectory = path.join(await stagedDependency(server, packageRoot, `@img/sharp-${target}`), "lib");
  const addonPattern = new RegExp(`^sharp-${target}(?:-\\d+\\.\\d+\\.\\d+)?\\.node$`);
  let addonNames;
  try { addonNames = (await readdir(addonDirectory)).filter(name => addonPattern.test(name)); }
  catch (error) { if (error?.code === "ENOENT") addonNames = []; else throw error; }
  if (addonNames.length !== 1) throw thumbnailMissing(`Packaged thumbnail runtime is missing for ${target}: ${record(path.join(addonDirectory, `sharp-${target}.node`))}`);
  const addon = path.join(addonDirectory, addonNames[0]);
  await requireTargetBinary(addon, target, record(addon));
  files.push(record(addon));
  const [libvipsPackage, pattern] = SHARP_LIBVIPS[platform](arch);
  const libDirectory = path.join(await stagedDependency(server, packageRoot, `@img/${libvipsPackage}`), "lib");
  let names;
  try { names = (await readdir(libDirectory)).filter(name => pattern.test(name)); }
  catch (error) { if (error?.code === "ENOENT") names = []; else throw error; }
  if (names.length !== 1) throw thumbnailMissing(`Packaged thumbnail runtime is missing libvips for ${target}: ${record(libDirectory)}`);
  const libvips = path.join(libDirectory, names[0]);
  await requireTargetBinary(libvips, target, record(libvips));
  files.push(record(libvips));
  return { package: "sharp", version: pkg.version, files };
}

/** The ONNX Runtime WebAssembly files the memory worker loads (server/memory/embedding-runtime.ts), exactly as
 * scripts/stage-memory-runtime.mjs recorded them: regular files, the recorded size and SHA-256, inside the server
 * resources, from the onnxruntime-web release that matches the native one, and the onnxruntime-common they import
 * present at the recorded place and version. Server resources ship outside the ASAR archive (Resources/server), so
 * these are plain files on disk that ONNX Runtime reads directly. */
export const MEMORY_WASM_FILES = Object.freeze(["memory/ort-wasm/ort.node.min.mjs", "memory/ort-wasm/ort-wasm-simd-threaded.mjs", "memory/ort-wasm/ort-wasm-simd-threaded.wasm"]);
export async function validatePackagedWasmBackend(server, manifest) {
  const backend = manifest.wasmBackend;
  if (!backend || backend.package !== "onnxruntime-web" || !Array.isArray(backend.files)) throw new Error("Packaged memory runtime manifest has no WebAssembly backend");
  const native = manifest.packages?.find(entry => entry.name === "onnxruntime-node");
  if (backend.version !== native?.version) throw new Error(`Packaged WebAssembly backend ${backend.version} differs from the native ONNX Runtime ${native?.version}`);
  const inside = (relativePath) => {
    if (typeof relativePath !== "string" || path.isAbsolute(relativePath)) throw new Error("Invalid packaged WebAssembly backend path");
    const resolved = path.resolve(server, relativePath), relative = path.relative(server, resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Packaged WebAssembly backend path escapes server resources");
    return resolved;
  };
  for (const required of MEMORY_WASM_FILES) if (!backend.files.some(file => file.path === required)) throw new Error(`Packaged WebAssembly backend is missing ${required}`);
  for (const file of backend.files) {
    const resolved = inside(file.path);
    try { await requireRegularFile(resolved); }
    catch (error) { if (error?.code === "ENOENT") throw new Error(`Packaged WebAssembly backend is missing ${file.path}`); throw error; }
    const bytes = await readFile(resolved);
    if (bytes.length !== file.bytes || createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error(`Packaged WebAssembly backend file differs from its staging record: ${file.path}`);
  }
  const commonRoot = inside(backend.common?.path);
  const common = JSON.parse(await readFile(path.join(commonRoot, "package.json"), "utf8"));
  if (common.name !== "onnxruntime-common" || common.version !== backend.common.version) throw new Error("Packaged WebAssembly backend cannot resolve its recorded onnxruntime-common");
  return backend;
}

/** Target identity is established from packaged bytes, never the staging host.
 * Intel macOS has no native binding in the pinned onnxruntime-node; there the
 * native files are recorded as missing and the WebAssembly executor, required on
 * every target, is what runs the model.
 */
export async function validatePackagedMemoryRuntime(resources, platform, archValue, required = true) {
  const server = path.join(resources, "server");
  const manifestFile = path.join(server, "memory-runtime-manifest.json");
  try { await lstat(manifestFile); }
  catch (error) { if (error?.code === "ENOENT" && !required) return; throw error; }
  const arch = typeof archValue === "string" ? archValue : ({ 1: "x64", 3: "arm64" })[archValue];
  const target = `${platform}-${arch}`;
  if (!["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"].includes(target)) throw new Error(`Unsupported packaged memory target: ${target}`);
  for (const file of [manifestFile, path.join(server, "memory-model-manifest.json"), path.join(server, "memory/worker.js"), path.join(server, "browser-extension-panel-avatar-encoder.js"), path.join(server, "bot-package-guard-worker.js"), path.join(server, "engine-history-worker.js"),
    path.join(server, "transcript-read-worker.js"), path.join(server, "inbox-fill-worker.js")]) await requireRegularFile(file);
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  const model = JSON.parse(await readFile(path.join(server, "memory-model-manifest.json"), "utf8"));
  const runtimes = manifest.packages?.filter(entry => entry.name === "onnxruntime-node");
  if (!Array.isArray(runtimes) || runtimes.length !== 1 || !manifest.packages.some(entry => entry.name === "@huggingface/transformers" && entry.version === model.runtimeVersion)) throw new Error("Packaged memory runtime manifest is incomplete or mismatched");
  const runtime = runtimes[0];
  if (typeof runtime.path !== "string" || path.isAbsolute(runtime.path)) throw new Error("Invalid packaged memory runtime path");
  const packageRoot = path.resolve(server, runtime.path), relative = path.relative(server, packageRoot);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Packaged memory runtime path escapes server resources");
  await requireRealDirectory(packageRoot, platform === "win32" ? undefined : 0o755);
  const packageFile = path.join(packageRoot, "package.json"); await requireRegularFile(packageFile);
  const pkg = JSON.parse(await readFile(packageFile, "utf8"));
  if (pkg.name !== "onnxruntime-node" || pkg.version !== runtime.version) throw new Error("Packaged ONNX Runtime version differs from manifest");
  const nativeRoot = path.join(packageRoot, "bin/napi-v6", platform, arch);
  const libraries = platform === "darwin" ? [`libonnxruntime.${pkg.version}.dylib`]
    : platform === "linux" ? ["libonnxruntime.so.1"]
    : ["onnxruntime.dll", "DirectML.dll", "dxcompiler.dll", "dxil.dll"];
  const files = [], missingFiles = [];
  for (const name of ["onnxruntime_binding.node", ...libraries]) {
    const file = path.join(nativeRoot, name), recordPath = path.relative(server, file).split(path.sep).join("/");
    try { await requireRegularFile(file); }
    catch (error) { if (error?.code === "ENOENT") { missingFiles.push(recordPath); continue; } throw error; }
    const handle = await open(file, "r");
    try {
      const bytes = Buffer.alloc(65536), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const actual = executableTarget(bytes.subarray(0, bytesRead));
      if (actual !== target) throw new Error(`Packaged memory architecture mismatch: ${recordPath} is ${actual}, expected ${target}`);
    } finally { await handle.close(); }
    files.push(recordPath);
  }
  const nativeBackendAvailable = missingFiles.length === 0;
  if (!nativeBackendAvailable && !MEMORY_NATIVE_OPTIONAL_TARGETS.has(target)) throw new Error(`Packaged memory native runtime is missing for ${target}: ${missingFiles.join(", ")}`);
  // Every target ships the WebAssembly executor: it is the only one on Intel macOS and the fallback everywhere else.
  const wasmBackend = await validatePackagedWasmBackend(server, manifest);
  const stagingHost = manifest.stagingHost ?? { platform: manifest.platform, arch: manifest.arch };
  if (typeof stagingHost.platform !== "string" || typeof stagingHost.arch !== "string") throw new Error("Packaged memory staging identity is missing");
  const thumbnailBackend = await validatePackagedThumbnailRuntime(server, manifest, platform, arch, !MEMORY_NATIVE_OPTIONAL_TARGETS.has(target));
  const verified = { ...manifest, platform, arch, stagingHost, nativeBackendAvailable,
    nativeBackend: { package: pkg.name, version: pkg.version, files, missingFiles }, wasmBackendAvailable: true, wasmBackend, thumbnailBackend };
  await writeFile(manifestFile, JSON.stringify(verified, null, 2) + "\n");
  return verified;
}

/** The packaged Electron executable of the target (what the engine-exclusion addon is loaded with). */
function packagedElectronBinary(context) {
  const name = context.packager?.appInfo?.productFilename ?? "Murage";
  if (context.electronPlatformName === "darwin") return path.join(context.appOutDir, `${name}.app`, "Contents", "MacOS", name);
  if (context.electronPlatformName === "win32") return path.join(context.appOutDir, `${name}.exe`);
  return path.join(context.appOutDir, context.packager.executableName ?? name);
}

// electron-builder normalizes copied resource directories to 0775. That is
// unsafe for a root-owned executable path after DEB/AppImage installation, so
// repair and revalidate the exact tree after resources are copied and before
// either artifact target is assembled.
export default async function afterPack(context) {
  const resources = context.packager?.getResourcesDir?.(context.appOutDir) ?? (
    context.electronPlatformName === "darwin"
      ? path.join(context.appOutDir, "Murage.app", "Contents", "Resources")
      : path.join(context.appOutDir, "resources")
  );
  if (context.electronPlatformName === "win32" && context.packager) await removeForeignWindowsAddons(context.appOutDir);
  if (context.packager) {
    const signal = assertSignalPackaging(resources);
    if (signal) console.log(signal);
  }
  if (context.packager && context.electronPlatformName === "win32") {
    console.log("Windows Sentinel entry:", assertWindowsGui(await readFile(packagedElectronBinary(context))));
  }
  if (context.packager) console.log("OS shell package guard:", assertPackagedShell(context.appOutDir));
  validatePackagedGepa(resources, context);
  // A desktop without the production control-plane key refuses every production Cloud home: the packaged control-plane module must be byte-identical to the gate-tested source.
  if (context.packager) console.log("control-plane pin:", JSON.stringify(await validatePackagedProdPin(resources)));
  if(context.electronPlatformName==="darwin"&&context.packager){const arch=typeof context.arch==="string"?context.arch:({1:"x64",3:"arm64"})[context.arch];validateNotificationAuthorizationResource(resources,arch);await requireRegularFile(path.join(resources,"notification-authorization.node"),0o755);}
  // Without the engine-exclusion addon Murage cannot clean a deleted conversation out of the engines' files; refuse a package that lacks it.
  if (context.packager) {
    if (context.electronPlatformName === "darwin" || context.electronPlatformName === "win32") {
      const anchoredFile = path.join(resources, "anchored-read.node");
      await requireRegularFile(anchoredFile, context.electronPlatformName === "win32" ? undefined : 0o755);
      if (context.electronPlatformName !== "win32") console.log(proveAnchoredReadResource(anchoredFile, packagedElectronBinary(context)));
    }
    const exclusionArch = typeof context.arch === "string" ? context.arch : ({ 1: "x64", 3: "arm64" })[context.arch];
    // R16/R25: a Windows package must carry the release-CRT addon; the build script's own receipt for this target is mandatory here.
    const exclusionReceipt = path.join(EXCLUSION_BUILD_ROOT, `${context.electronPlatformName}-${exclusionArch}`, "build.json");
    const exclusionFile = validateEngineExclusionResource(resources, context.electronPlatformName, exclusionArch, exclusionReceipt);
    await requireRegularFile(exclusionFile, context.electronPlatformName === "win32" ? undefined : 0o755);
    // Loads it for real with the TARGET package's own Electron binary (run as Node); a package this machine cannot run is refused.
    if (context.electronPlatformName !== "win32") console.log(`engine-exclusion addon: ${loadEngineExclusionResource(exclusionFile, context.electronPlatformName, exclusionArch, ENGINE_EXCLUSION_ADDON_VERSION, (command, args, env) => execFileSync(command, args, { timeout: 240000, env: { ...process.env, ...env } }), packagedElectronBinary(context))}`);
  }
  await validateCloudflared(resources, context.electronPlatformName, Boolean(context.packager));
  await validateFuigo(resources, context.electronPlatformName, Boolean(context.packager));
  const fuigoProbe = await validateFuigoProbeResources(resources, context.electronPlatformName, Boolean(context.packager));
  // Every Windows native file we build ourselves may import only system DLLs: a /MD build once imported VCRUNTIME140.dll, so the addon
  // would not load on a clean Windows machine and every native feature failed closed (Murage 1.0.3).
  if (context.packager && context.electronPlatformName === "win32") console.log("windows native imports:", JSON.stringify(assertWindowsNativeImports([path.join(resources, "engine-exclusion.node"), path.join(resources, "anchored-read.node"), ...(fuigoProbe ? [fuigoProbe.file] : [])])));
  await validatePackagedMemoryRuntime(resources, context.electronPlatformName, context.arch, Boolean(context.packager));
  // The bundled local model: exact manifest bytes on every target, Intel macOS included. A release build must carry it.
  if (context.packager) {
    const modelArch = typeof context.arch === "string" ? context.arch : ({ 1: "x64", 3: "arm64" })[context.arch];
    const modelManifest = JSON.parse(await readFile(path.join(resources, "server", "memory-model-manifest.json"), "utf8"));
    console.log("memory model:", JSON.stringify(await validatePackagedMemoryModel(resources, context.electronPlatformName, modelArch, modelManifest, process.env.MURAGE_REQUIRE_BUNDLED_MODEL === "1")));
  }
  // Resource copying only warns about missing sources. Validate the exact target
  // and complete pinned inventory before signing can change executable bytes.
  if (context.packager) {
    const arch = typeof context.arch === "string" ? context.arch : ({ 1: "x64", 3: "arm64" })[context.arch];
    verifyBrowserBundle(path.join(resources, "browser-engine"), `${context.electronPlatformName}-${arch}`);
  }

  // electron-builder's single-file extraResources copier does not run its
  // Windows signing transformer. Sign only the verified packaged copy, using
  // the same configured signer as the app and installer, before archiving it.
  if (context.electronPlatformName === "win32" && context.packager) {
    // Option A (Sean 2026-11-18T06:42Z): sign exactly as 1.0.18 shipped, through electron-builder's azureSignOptions
    // signer. Any other signer, a weakened config, or missing Azure credentials (electron-builder does not check
    // the environment itself) refuses the package here, before anything is signed or archived.
    assertAzureSigning(context.packager.config);
    const { file: driver } = verifyPackagedWindowsDriver(resources);
    verifyDriverNotices(resources);
    const browser = browserBundlePaths(path.join(resources, "browser-engine"), "win32-x64");
    const recovery = path.join(resources, "murage-recovery.exe");
    await requireRegularFile(recovery);
    const backupDirectory = path.join(resources, "backup-tools", "x64");
    const backupHelper = path.join(backupDirectory, "murage-backup-age.exe");
    verifyWindowsBackupTools(backupDirectory);
    await requireRegularFile(backupHelper);
    const backupStat = await lstat(backupHelper);
    if (backupStat.nlink !== 1 || backupStat.size < 1 || backupStat.size > 64 * 1024 ** 2) throw new Error("Packaged Windows backup helper is unsafe");
    const addons = ["engine-exclusion.node", "anchored-read.node", "presence-guard.node"].map(name => path.join(resources, name));
    for (const addon of addons) await requireRegularFile(addon);
    // The 1.0.18 list plus the native addons 1.0.19 ships. The three upstream
    // backup assets keep their exact raw pins (the helper pins raw age bytes).
    const executables = [
      path.join(resources, HARNESS_RESOURCE_DIRECTORIES.MURAGE_FUIGO_DIR, FUIGO_EXECUTABLE_NAMES.win32),
      browser.engine, browser.chrome, recovery,
      backupHelper,
      ...(fuigoProbe ? [fuigoProbe.file] : []),
      ...addons,
    ];
    for (const executable of executables) {
      if (await context.packager.signIf(executable) !== true) {
        throw new Error(`Packaged Windows signing did not complete: ${path.basename(executable)}`);
      }
    }
    for (const [file, pin] of [[browser.engine, WINDOWS_BROWSER_IMAGE_PINS.engine], [browser.chrome, WINDOWS_BROWSER_IMAGE_PINS.chrome]]) {
      if (!verifyWindowsBrowserImage(await readFile(file), pin).signed) throw new Error("Packaged Windows browser signing left an unsigned image");
    }
    writePackageBuildProvenance(context.packager.projectDir, resources);
    verifyWindowsBackupTools(backupDirectory);
    // The signed addons load for real in the target Electron (run as Node) before any signature is trusted.
    const electron = packagedElectronBinary(context);
    console.log(`signed engine-exclusion addon: ${loadEngineExclusionResource(path.join(resources, "engine-exclusion.node"), "win32", "x64", ENGINE_EXCLUSION_ADDON_VERSION, (command, args, env) => execFileSync(command, args, { timeout: 240000, env: { ...process.env, ...env } }), electron)}`);
    console.log(proveAnchoredReadResource(path.join(resources, "anchored-read.node"), electron));
    // The packaged addon's own WinVerifyTrust check (no PowerShell anywhere: murage-releases #1); a package without it was refused above.
    const nativeSignatures = nativeAuthenticodeIn(resources);
    if (!nativeSignatures) throw new Error("Packaged Windows signature check needs the engine-exclusion addon (version " + ENGINE_EXCLUSION_ADDON_VERSION + ")");
    await verifyWindowsBrowserSignatures([...executables, driver], process.env.SystemRoot, nativeSignatures);
    if (fuigoProbe) await stampSignedFuigoProbe(fuigoProbe);
  }

  await writeAppUpdate(context, resources);
  if (context.electronPlatformName !== "linux") return;

  await validatePackagedCage(resources, context.arch, Boolean(context.packager));
  if (context.packager) {
    const x11 = path.join(resources, "cua-x11-x64");
    await requireRealDirectory(x11);
    for (const [name, pin] of Object.entries(X11_FILES)) {
      const file = path.join(x11, name);
      await requireRegularFile(file, 0o755);
      if (sha256(await readFile(file)) !== pin) throw new Error("Packaged X11 driver checksum mismatch: " + name);
    }
    verifyDriverNotices(resources);
    for (const name of LICENSE_FILES) await requireRegularFile(path.join(resources, "licenses/cua-driver-previous", name), 0o644);
  }
  const cuaRoot = path.join(resources, "cua-linux-x64");
  const licenses = path.join(cuaRoot, "licenses");
  for (const directory of [context.appOutDir, resources, cuaRoot, licenses]) {
    await requireRealDirectory(directory);
  }
  for (const executable of ["cua-driver", "cua-cursor-theme"]) {
    await requireRegularFile(path.join(cuaRoot, executable), 0o755);
  }
  await requireRegularFile(path.join(cuaRoot, "release.json"), 0o644);
  for (const license of LICENSE_FILES) {
    await requireRegularFile(path.join(licenses, license), 0o644);
  }
}
