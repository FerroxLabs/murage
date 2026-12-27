// Stage the macOS CUA executable and native SDK outside ASAR. The npm SDK
// deliberately does not ship the `cua-driver` CLI, so packaging must fail
// loudly instead of producing an app whose "This computer" option can never
// work. The driver is the pinned release file, from CUA_DRIVER_PATH, from the
// cache of an earlier run, or downloaded. Whichever it is, its SHA-256 is
// compared before the file is started, copied or signed; any other file stops
// the build. An installed CuaDriver.app is not a source: its driver is signed as
// part of that app, so its digest is never the one of the release file.
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, stat, chmod, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { CUA_DRIVER_RELEASE as release } from "./cua-driver-pin.mjs";
import { fetchPinned } from "./download-retry.mjs";
import { resolveCuaMacArches } from "./cua-mac-arches.mjs";
import { safeWipe } from "../server/testing/safe-wipe.mjs";

if (process.platform !== "darwin") throw new Error("prepare-cua is macOS-only");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = promisify(execFile);
const stage = join(root, "dist-native");
const sdkEntry = fileURLToPath(import.meta.resolve("@trycua/cua-driver"));
const sdkRoot = realpathSync(join(dirname(sdkEntry), ".."));
const dependencyRoot = join(sdkRoot, "..", "..");
const sdkPackage = JSON.parse(await readFile(join(sdkRoot, "package.json"), "utf8"));
const expectedVersion = String(sdkPackage.version);
// Pinned to an exact version — never a floating range for a shipped binary.
// cua-driver-pin.mjs covers the official GitHub release archive; the per-arch entries in
// NATIVE_ASSETS cover the two dylib/.node files the npm optional packages
// deliver, which used to be copied into the app unverified.
//
// Provenance for 0.84.1: the darwin-universal archive digest matches the
// release's own checksums.txt, its `cua-driver` member is a Mach-O universal
// x86_64+arm64 executable, and both @trycua/cua-driver-darwin-* archives were
// downloaded without install scripts, verified against their published
// SHA-512 integrity and SHA-1 shasum, then SHA-256 hashed. The Developer ID
// signature was NOT checked on the Linux build host: run the codesign checks
// listed in cua-driver-0.84.1-provenance.json on a Mac before shipping.
// At 0.84.1 each darwin package carries only its own architecture's
// dylib/.node (0.73.7 published one universal pair in both), so the two
// pins differ.
const NATIVE_ASSETS = Object.freeze({
  arm64: Object.freeze({
    "libcua_driver_sdk.dylib": "9f8eb70953b9d77280acbfdaea194762a1ef2a6d70afb308e9201d6206d72735",
    "cua_driver_node_runtime.node": "dedc2d6c6fb79c213aee8c109054e2dae165e4de6b1db2ebebfe4ba6a7c07172",
  }),
  x64: Object.freeze({
    "libcua_driver_sdk.dylib": "346fd4dfca61d67e484d20875ae86fa7c69ddfb5c9b212513eed010cab3d5908",
    "cua_driver_node_runtime.node": "2493fc005f67b2e81042d87010efe3eeb2356773a42ee50f8bfd3c5588430b22",
  }),
});
if (expectedVersion !== release.version) {
  throw new Error(
    `CUA SDK ${expectedVersion} has no pinned executable asset in prepare-cua.mjs; update the release checksum first`,
  );
}

const provenance = JSON.parse(await readFile(new URL(`./cua-driver-${release.version}-provenance.json`, import.meta.url), "utf8"));
const executableSha256 = provenance.packages.find((entry) => entry.name === release.file).executable.sha256;

/** The bytes of the driver at `file`, only when they are the pinned ones. */
async function pinnedDriver(file, advice) {
  const bytes = await readFile(file);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== executableSha256) {
    throw new Error(`CUA Driver ${release.version} at ${file} is not the pinned release file: expected ${executableSha256}, got ${digest}. ${advice}`);
  }
  return bytes;
}

async function officialBinary() {
  const cache = join(root, "node_modules", ".cache", "murage", `cua-driver-${release.version}`);
  const cachedBinary = join(cache, "cua-driver");
  if (existsSync(cachedBinary)) return cachedBinary;

  await safeWipe(cache, { within: root });
  const unpacked = join(cache, "unpacked");
  await mkdir(unpacked, { recursive: true });
  console.log(`Downloading CUA Driver ${release.version} from the official release…`);
  const response = await fetchPinned(release.url, { headers: { "user-agent": "Murage-packager" } }, { timeoutMs: 180_000, sha256: release.sha256 });
  if (!response.ok) throw new Error(`CUA Driver download failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== release.sha256) {
    throw new Error(`CUA Driver checksum mismatch: expected ${release.sha256}, got ${digest}`);
  }
  const archive = join(cache, release.file);
  await writeFile(archive, bytes);
  await run("/usr/bin/tar", ["-xzf", archive, "-C", unpacked, "cua-driver"]);
  await chmod(join(unpacked, "cua-driver"), 0o755);
  // Moved into place whole, so an interrupted run leaves nothing that a later one takes for the cached driver.
  await rename(join(unpacked, "cua-driver"), cachedBinary);
  return cachedBinary;
}

// Absolute, so the file that is compared is the one that is started: a bare name would be looked up in PATH.
const supplied = process.env.CUA_DRIVER_PATH && resolve(process.env.CUA_DRIVER_PATH);
const binary = supplied || (await officialBinary());
// Every source passes here before anything else touches the file. Only the staged copies are signed again below, never the
// original, so the next run compares and copies the same original.
const driverBytes = await pinnedDriver(
  binary,
  supplied
    ? `CUA_DRIVER_PATH must be the unchanged cua-driver from ${release.file}, not a copy that was signed again.`
    : `Delete ${dirname(binary)} and run this again to download it.`,
);
const details = await stat(binary);
if (!details.isFile() || (details.mode & 0o111) === 0) {
  throw new Error(`cua-driver is not an executable file: ${binary}`);
}
const { stdout: versionText } = await run(binary, ["--version"], { timeout: 5000 });
if (versionText.match(/cua-driver\s+([\d.]+)/)?.[1] !== expectedVersion) {
  throw new Error(`the pinned cua-driver at ${binary} does not report version ${expectedVersion}`);
}

// The mac app ships for two architectures, each with its own staging dir that
// electron-builder selects via ${arch} in extraResources. The driver
// executable is the official universal binary (same bytes in both dirs, and
// asserted universal below so a future non-universal pin fails loudly here,
// not on a user's Intel Mac); the SDK's dylib/.node are genuinely per-arch,
// pulled from the two darwin native packages that pnpm installs because of
// supportedArchitectures in pnpm-workspace.yaml.
const MAC_ARCHES = resolveCuaMacArches(process.env);

const { stdout: archList } = await run("/usr/bin/lipo", ["-archs", binary]);
for (const arch of MAC_ARCHES) {
  const lipoName = arch === "x64" ? "x86_64" : arch;
  if (!archList.trim().split(/\s+/).includes(lipoName)) {
    throw new Error(`cua-driver at ${binary} is not universal: has [${archList.trim()}], needs ${lipoName}`);
  }
}

for (const arch of MAC_ARCHES) {
  const archStage = join(stage, arch);
  await safeWipe(archStage, { within: root });
  await mkdir(archStage, { recursive: true });
  await writeFile(join(archStage, "cua-driver"), driverBytes);
  await chmod(join(archStage, "cua-driver"), 0o755);
  // Give the staged file a temporary signature of its own; electron-builder
  // replaces it with the enclosing app's identity during its nested-code
  // signing pass.
  await run("/usr/bin/codesign", ["--force", "--sign", "-", "--options", "runtime", join(archStage, "cua-driver")]);

  const nativeDir = join(archStage, "cua-sdk", "native");
  const nativePackage = join(dependencyRoot, "@trycua", `cua-driver-darwin-${arch}`);
  if (!existsSync(nativePackage)) {
    throw new Error(
      `required CUA darwin-${arch} native package is missing — is supportedArchitectures.cpu set in pnpm-workspace.yaml?`,
    );
  }
  await mkdir(nativeDir, { recursive: true });
  const expectedNative = NATIVE_ASSETS[arch];
  if (!expectedNative) throw new Error(`no pinned CUA native digests for darwin-${arch}`);
  await Promise.all(
    Object.entries(expectedNative).map(async ([name, sha256]) => {
      const source = join(realpathSync(nativePackage), name);
      const digest = createHash("sha256").update(await readFile(source)).digest("hex");
      if (digest !== sha256) {
        throw new Error(
          `CUA ${release.version} darwin-${arch} ${name} digest mismatch: expected ${sha256}, got ${digest}`,
        );
      }
      await copyFile(source, join(nativeDir, name));
    }),
  );
}

// Bundle the JS side into one ESM file so electron-builder's intentional
// node_modules exclusion cannot drop it. The SDK resolves its native library
// through @ubjs at runtime; redirect those generated lookups to the native
// files staged beside the bundle. The bundle is pure JS — built once, shipped
// in both arch dirs.
const bundle = join(stage, MAC_ARCHES[0], "cua-sdk", "cua-sdk.mjs");
await build({
  stdin: {
    contents: [
      'export { EmbeddedCuaDriverHost } from "@trycua/cua-driver/embedded";',
      'export { requestMacOSPermissions, hasRequiredMacOSPermissions } from "@trycua/cua-driver/electron";',
    ].join("\n"),
    resolveDir: root,
    sourcefile: "murage-cua-entry.mjs",
    loader: "js",
  },
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  banner: {
    js: 'import { createRequire as __murageCreateRequire } from "node:module"; const require = __murageCreateRequire(import.meta.url);',
  },
  outfile: bundle,
  logLevel: "silent",
});
const bundledSource = await readFile(bundle, "utf8");
const resolverPattern = /function resolveLibPath\d*\(opts\) \{/g;
const resolvers = bundledSource.match(resolverPattern) ?? [];
if (resolvers.length !== 1) {
  throw new Error("could not patch the bundled CUA native-library resolver");
}
await writeFile(
  bundle,
  bundledSource.replace(
    resolverPattern,
    `${resolvers[0]}\n      if (process.env.MURAGE_CUA_SDK_LIBRARY) return resolveOverride(opts.crateName, process.env.MURAGE_CUA_SDK_LIBRARY);`,
  ),
);

for (const arch of MAC_ARCHES.slice(1)) {
  await copyFile(bundle, join(stage, arch, "cua-sdk", "cua-sdk.mjs"));
}

console.log(`Staged CUA for ${MAC_ARCHES.join(" + ")} from ${binary}`);
