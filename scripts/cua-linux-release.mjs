import bundle from "../electron/cua-linux-bundle.cjs";
import { modifiedDriver } from "./cua-modified.mjs";
import { verifyGlibcFloor, verifyNeededLibraries } from "./linux-floor.mjs";
import { isRetryableStatus, mirrorUrlFor } from "./download-retry.mjs";
import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { safeWipe } from "../server/testing/safe-wipe.mjs";

const run = promisify(execFile);
const KIB = 1024;
const MIB = KIB * KIB;
const TAR_BLOCK_SIZE = 512;
export const LICENSE_FILES = Object.freeze([
  "LICENSE.md",
  "Inter-OFL-1.1.txt",
  "THIRD_PARTY_LICENSES.html",
  "THIRD_PARTY_NOTICES.md",
  "SBOM.cdx.json",
]);

export const LINUX_CUA_RELEASE = Object.freeze({
  version: "0.84.1",
  archiveName: "cua-driver-rs-0.84.1-linux-x86_64-binary.tar.gz",
  archiveSize: 31_557_343,
  archiveSha256: "264a2e629ecb3d3b5217d361f604f043cba6883fafc439c0deb0a02d48b40a3a",
  driverSha256: "a2c1c2de1b92851b8a90d68b5a36c6731638a1ce0b6b6557e81b4b77a7112e23",
  cursorThemeSha256: "833c6c4f51995e54a232c71776222f938da0681ad952c32dd3f83cc7ddb81b29",
  url:
    "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.84.1/" +
    "cua-driver-rs-0.84.1-linux-x86_64-binary.tar.gz",
  maxArchiveBytes: 64 * MIB,
  maxExpandedBytes: 128 * MIB,
});

// Pin the complete upstream archive shape, even though Murage extracts
// only the two CLI runtime files. A release that silently grows a new native
// payload must receive an explicit review and checksum update first.
const ARCHIVE_MEMBERS = Object.freeze({
  "cua-driver": Object.freeze({
    kind: "file",
    size: 39_014_688,
    sha256: LINUX_CUA_RELEASE.driverSha256,
    staged: true,
    mode: 0o755,
  }),
  "cua-cursor-theme": Object.freeze({
    kind: "file",
    size: 2_180_592,
    sha256: LINUX_CUA_RELEASE.cursorThemeSha256,
    staged: true,
    mode: 0o755,
  }),
  "libcua_driver_sdk.so": Object.freeze({
    kind: "file",
    size: 33_854_824,
    sha256: "9aded998b06fda4a29227e7401c05eb2c22937bc55114432d777606a4c18672b",
  }),
  "cua_driver_node_runtime.node": Object.freeze({
    kind: "file",
    size: 972_744,
    sha256: "cb218c4e490b7447334fb57edfe5b115efae39e944ed50506822339ad15244e0",
  }),
  "cua_driver_abi.h": Object.freeze({
    kind: "file",
    size: 7_727,
    sha256: "0d97f213cca9da10d20d02ff317dd017e29f7f9721b3cdaef581e83f5a65c5cd",
  }),
  "wayland-helper/": Object.freeze({ kind: "directory", size: 0 }),
  "wayland-helper/winrects@cua/": Object.freeze({ kind: "directory", size: 0 }),
  "wayland-helper/winrects@cua/extension.js": Object.freeze({
    kind: "file",
    size: 43_381,
    sha256: "c4d8fd0abbbf9590b8407c5e9269cdac39e73c4dd1d26860e60e79947bfdc78c",
  }),
  "wayland-helper/winrects@cua/metadata.json": Object.freeze({
    kind: "file",
    size: 231,
    sha256: "6714ce491a37d8762511ff2c56fb21ec3948b83a03f211e5356574c85aacbfde",
  }),
  "wayland-helper/install.sh": Object.freeze({
    kind: "file",
    size: 1_932,
    sha256: "1f36c163562d8d7a3a711e69625adc33895a511a1ca0f2bb8f516c3aca0906fb",
  }),
  "wayland-helper/README.md": Object.freeze({
    kind: "file",
    size: 10_130,
    sha256: "d103e815bd456130fc13f59b1d1a936fe46638d5bf610b5854c8c9f2a100559f",
  }),
});

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function tarString(buffer, start, length) {
  const field = buffer.subarray(start, start + length);
  const nul = field.indexOf(0);
  return field.subarray(0, nul === -1 ? field.length : nul).toString("utf8");
}

function tarOctal(buffer, start, length, label) {
  const raw = tarString(buffer, start, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) throw new Error(`invalid tar ${label}`);
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid tar ${label}`);
  return value;
}

function tarHeaderChecksum(header) {
  const copy = Buffer.from(header);
  copy.fill(0x20, 148, 156);
  return copy.reduce((sum, value) => sum + value, 0);
}

function safeArchivePath(name) {
  if (
    !name ||
    name.includes("\\") ||
    name.includes("\0") ||
    path.posix.isAbsolute(name) ||
    name.split("/").some((component) => component === ".." || component === ".")
  ) {
    throw new Error(`unsafe CUA archive path: ${JSON.stringify(name)}`);
  }
  return name;
}

/**
 * Parse the pinned tarball without delegating extraction to a general-purpose
 * archive tool. Only regular files and directories from the reviewed manifest
 * are accepted; links, PAX/GNU extensions, devices and duplicate names fail.
 */
export function parseLinuxCuaArchive(
  archiveBytes,
  release = LINUX_CUA_RELEASE,
  archiveMembers = ARCHIVE_MEMBERS,
) {
  if (!Buffer.isBuffer(archiveBytes)) archiveBytes = Buffer.from(archiveBytes);
  if (archiveBytes.length > release.maxArchiveBytes) {
    throw new Error("CUA archive exceeds the compressed size limit");
  }
  if (release.archiveSize != null && archiveBytes.length !== release.archiveSize) {
    throw new Error("CUA archive size does not match the pinned release");
  }
  if (sha256(archiveBytes) !== release.archiveSha256) {
    throw new Error("CUA archive checksum mismatch");
  }

  let tar;
  try {
    tar = gunzipSync(archiveBytes, { maxOutputLength: release.maxExpandedBytes });
  } catch (error) {
    throw new Error(`CUA archive could not be decompressed safely: ${error?.message ?? error}`);
  }
  if (tar.length > release.maxExpandedBytes) {
    throw new Error("CUA archive exceeds the expanded size limit");
  }

  const seen = new Set();
  const staged = new Map();
  let offset = 0;
  let ended = false;
  while (offset + TAR_BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK_SIZE);
    if (header.every((value) => value === 0)) {
      ended = true;
      break;
    }

    const expectedChecksum = tarOctal(header, 148, 8, "checksum");
    if (expectedChecksum !== tarHeaderChecksum(header)) {
      throw new Error("CUA archive contains an invalid tar header checksum");
    }
    const prefix = tarString(header, 345, 155);
    const basename = tarString(header, 0, 100);
    const name = safeArchivePath(prefix ? `${prefix}/${basename}` : basename);
    if (seen.has(name)) throw new Error(`duplicate CUA archive member: ${name}`);
    seen.add(name);

    const expected = archiveMembers[name];
    if (!expected) throw new Error(`unexpected CUA archive member: ${name}`);
    const typeByte = header[156];
    const kind = typeByte === 0 || typeByte === 0x30 ? "file" : typeByte === 0x35 ? "directory" : "special";
    if (kind !== expected.kind) {
      throw new Error(`unsupported CUA archive member type for ${name}`);
    }
    if (tarString(header, 157, 100)) {
      throw new Error(`CUA archive links are not allowed: ${name}`);
    }

    const size = tarOctal(header, 124, 12, "member size");
    if (size !== expected.size) throw new Error(`unexpected CUA archive member size for ${name}`);
    const dataOffset = offset + TAR_BLOCK_SIZE;
    const paddedSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    const nextOffset = dataOffset + paddedSize;
    if (nextOffset > tar.length) throw new Error(`truncated CUA archive member: ${name}`);

    if (kind === "file") {
      const bytes = Buffer.from(tar.subarray(dataOffset, dataOffset + size));
      if (sha256(bytes) !== expected.sha256) {
        throw new Error(`CUA archive member checksum mismatch: ${name}`);
      }
      if (expected.staged) staged.set(name, bytes);
    }
    offset = nextOffset;
  }

  if (!ended || !tar.subarray(offset).every((value) => value === 0)) {
    throw new Error("CUA archive has invalid trailing data");
  }
  for (const name of Object.keys(archiveMembers)) {
    if (!seen.has(name)) throw new Error(`CUA archive is missing reviewed member: ${name}`);
  }
  return staged;
}

function releaseManifest() {
  return Object.freeze({
    schemaVersion: 1,
    version: LINUX_CUA_RELEASE.version,
    platform: "linux",
    arch: "x64",
    archive: {
      name: LINUX_CUA_RELEASE.archiveName,
      url: LINUX_CUA_RELEASE.url,
      size: LINUX_CUA_RELEASE.archiveSize,
      sha256: LINUX_CUA_RELEASE.archiveSha256,
    },
    sourceCommit: "7146d0d8ae3869bc5ddff8738603231f3a50bcbc",
    files: {
      "cua-driver": {
        sha256: LINUX_CUA_RELEASE.driverSha256,
        mode: "0755",
      },
      "cua-cursor-theme": {
        sha256: LINUX_CUA_RELEASE.cursorThemeSha256,
        mode: "0755",
      },
    },
  });
}

async function binaryVersion(binary) {
  const { stdout } = await run(binary, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 256 * KIB,
    env: {
      LANG: "C",
      LC_ALL: "C",
      CUA_DRIVER_RS_UPDATE_CHECK: "false",
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
    },
  });
  return stdout.trim();
}

async function validateBinaryManifest(binary, version = LINUX_CUA_RELEASE.version) {
  const { stdout } = await run(binary, ["manifest"], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 256 * KIB,
    env: {
      LANG: "C",
      LC_ALL: "C",
      CUA_DRIVER_RS_UPDATE_CHECK: "false",
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
    },
  });
  const manifest = JSON.parse(stdout);
  const invocationCommand = manifest.mcp_invocation?.command;
  const invocationPath =
    typeof invocationCommand === "string" && invocationCommand.length > 0
      ? await realpath(invocationCommand).catch(() => null)
      : null;
  if (
    manifest.schema_version !== "1" ||
    manifest.binary_version !== version ||
    invocationPath !== (await realpath(binary)) ||
    JSON.stringify(manifest.mcp_invocation?.args) !== JSON.stringify(version === "0.73.7" ? ["mcp"] : ["mcp", "--legacy-mcp"])
  ) {
    throw new Error("staged CUA Driver returned an incompatible manifest");
  }
}

export async function validateStagedLayout(stageDirectory) {
  const stageDetails = await lstat(stageDirectory);
  if (
    !stageDetails.isDirectory() ||
    stageDetails.isSymbolicLink() ||
    (stageDetails.mode & 0o777) !== 0o755
  ) {
    throw new Error("staged CUA release root must be a real 0755 directory");
  }
  const rootEntries = (await readdir(stageDirectory)).sort();
  const expectedRootEntries = ["cua-cursor-theme", "cua-driver", "licenses", "release.json"];
  if (JSON.stringify(rootEntries) !== JSON.stringify(expectedRootEntries)) {
    throw new Error("staged CUA release contains unexpected or missing entries");
  }
  const licensesDirectory = path.join(stageDirectory, "licenses");
  const licenseDirectoryDetails = await lstat(licensesDirectory);
  if (
    !licenseDirectoryDetails.isDirectory() ||
    licenseDirectoryDetails.isSymbolicLink() ||
    (licenseDirectoryDetails.mode & 0o777) !== 0o755
  ) {
    throw new Error("staged CUA licenses must be a real 0755 directory");
  }
  const licenseEntries = (await readdir(licensesDirectory)).sort();
  if (JSON.stringify(licenseEntries) !== JSON.stringify([...LICENSE_FILES].sort())) {
    throw new Error("staged CUA licenses contain unexpected or missing entries");
  }
  return { licensesDirectory };
}

async function validateStagedRuntime(stageDirectory, { licenseDirectory }) {
  const { licensesDirectory } = await validateStagedLayout(stageDirectory);
  const manifestDetails = await lstat(path.join(stageDirectory, "release.json"));
  if (
    !manifestDetails.isFile() ||
    manifestDetails.isSymbolicLink() ||
    (manifestDetails.mode & 0o777) !== 0o644
  ) {
    throw new Error("staged CUA release manifest must be a regular 0644 file");
  }
  const manifest = JSON.parse(
    await readFile(path.join(stageDirectory, "release.json"), "utf8"),
  );
  if (JSON.stringify(manifest) !== JSON.stringify(releaseManifest())) {
    throw new Error("staged CUA release manifest does not match the pinned release");
  }
  for (const [name, expected] of Object.entries(releaseManifest().files)) {
    const file = path.join(stageDirectory, name);
    const details = await lstat(file);
    if (
      !details.isFile() ||
      details.isSymbolicLink() ||
      (details.mode & 0o777) !== Number.parseInt(expected.mode, 8)
    ) {
      throw new Error(`staged CUA runtime has an invalid mode: ${name}`);
    }
    if (sha256(await readFile(file)) !== expected.sha256) {
      throw new Error(`staged CUA runtime checksum mismatch: ${name}`);
    }
  }
  for (const name of LICENSE_FILES) {
    const details = await lstat(path.join(licensesDirectory, name));
    if (!details.isFile() || details.isSymbolicLink() || (details.mode & 0o777) !== 0o644) {
      throw new Error(`staged CUA license resource has an invalid type or mode: ${name}`);
    }
    const expected = await readFile(path.join(licenseDirectory, name));
    const actual = await readFile(path.join(licensesDirectory, name));
    if (!actual.equals(expected)) throw new Error(`staged CUA license resource mismatch: ${name}`);
  }
  if ((await binaryVersion(path.join(stageDirectory, "cua-driver"))) !== `cua-driver ${LINUX_CUA_RELEASE.version}`) {
    throw new Error(`staged CUA Driver does not report version ${LINUX_CUA_RELEASE.version}`);
  }
  await validateBinaryManifest(path.join(stageDirectory, "cua-driver"));
  return manifest;
}

export async function readBoundedResponseBody(response, maxBytes) {
  const declaredLength = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel?.();
    throw new Error("downloaded CUA archive exceeds the compressed size limit");
  }
  if (!response.body) throw new Error("CUA Driver download returned no response body");
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of response.body) {
      const bytes = Buffer.from(chunk);
      total += bytes.length;
      if (total > maxBytes) {
        throw new Error("downloaded CUA archive exceeds the compressed size limit");
      }
      chunks.push(bytes);
    }
  } catch (error) {
    try {
      await response.body.cancel?.();
    } catch {}
    throw error;
  }
  return Buffer.concat(chunks, total);
}

async function readVerifiedArchive({
  release = LINUX_CUA_RELEASE,
  archivePath,
  cachePath,
  fetchImpl,
  offline,
  downloadTimeoutMs,
  downloadAttempts = 6,
  downloadRetryDelayMs = 5_000,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  for (const candidate of [archivePath, cachePath].filter(Boolean)) {
    try {
      const bytes = await readFile(candidate);
      if (
        bytes.length === release.archiveSize &&
        sha256(bytes) === release.archiveSha256
      ) {
        return bytes;
      }
      if (candidate === archivePath) throw new Error("provided CUA archive checksum mismatch");
    } catch (error) {
      if (candidate === archivePath || error?.code !== "ENOENT") throw error;
    }
  }
  if (offline) throw new Error("offline CUA staging requires an existing verified stage or archive cache");

  let bytes;
  let failure;
  // Upstream first, then the Ferrox mirror of the same pinned file; size and sha256 are checked below either way.
  for (const downloadUrl of [release.url, mirrorUrlFor(release.url)].filter(Boolean)) {
  failure = undefined;
  for (let attempt = 1; ; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), downloadTimeoutMs);
    timeout.unref?.();
    let transient;
    try {
      const response = await fetchImpl(downloadUrl, {
        headers: { "user-agent": "Murage-packager" },
        signal: controller.signal,
      });
      if (!response?.ok) {
        const status = response?.status;
        const error = new Error(`CUA Driver download failed: HTTP ${status ?? "unknown"}`);
        try { await response?.body?.cancel?.(); } catch {}
        if (isRetryableStatus(status)) transient = error;
        else throw error;
      } else {
        bytes = await readBoundedResponseBody(response, release.maxArchiveBytes);
      }
    } catch (error) {
      if (error?.message?.startsWith("CUA Driver download failed") || error?.message?.includes("exceeds")) { failure = error; break; }
      transient = controller.signal.aborted ? new Error("CUA Driver download timed out") : error;
    } finally {
      clearTimeout(timeout);
    }
    if (!transient) break;
    if (attempt >= downloadAttempts) { failure = transient; break; }
    await sleep(Math.min(60_000, downloadRetryDelayMs * 2 ** (attempt - 1)));
  }
  if (!failure) break;
  }
  if (failure) throw failure;
  if (bytes.length !== release.archiveSize) {
    throw new Error("downloaded CUA archive size does not match the pinned release");
  }
  if (sha256(bytes) !== release.archiveSha256) {
    throw new Error("downloaded CUA archive checksum mismatch");
  }
  const cacheDirectory = path.dirname(cachePath);
  await mkdir(cacheDirectory, { recursive: true });
  const temporaryDirectory = await mkdtemp(path.join(cacheDirectory, ".cua-archive-"));
  try {
    const temporaryArchive = path.join(temporaryDirectory, release.archiveName);
    await writeFile(temporaryArchive, bytes, { mode: 0o600, flag: "wx" });
    await rename(temporaryArchive, cachePath);
  } finally {
    await safeWipe(temporaryDirectory, { within: cacheDirectory });
  }
  return bytes;
}

export const X11_FILES = bundle.X11_FILES;
const previous = {
  ...LINUX_CUA_RELEASE,
  version: "0.73.7",
  archiveName: "cua-driver-rs-0.73.7-linux-x86_64-binary.tar.gz",
  archiveSize: 30_943_130,
  archiveSha256: "dd1fe766084961b7b13117b87321d7fc501ace870eb2d50330ef94921ba1081e",
  url: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.73.7/cua-driver-rs-0.73.7-linux-x86_64-binary.tar.gz",
  driverSha256: X11_FILES["cua-driver-previous"],
  cursorThemeSha256: X11_FILES["cua-cursor-theme"],
};
const previousMembers = {
  ...ARCHIVE_MEMBERS,
  "cua-driver": { kind: "file", size: 38_317_088, sha256: previous.driverSha256, staged: true },
  "cua-cursor-theme": { kind: "file", size: 2_167_088, sha256: previous.cursorThemeSha256, staged: true },
  "libcua_driver_sdk.so": { kind: "file", size: 33_083_976, sha256: "fb286d9865f3203d3de2ac3046329350c09ecbe2ebfac775528402c9afcfc8b2" },
  "cua_driver_node_runtime.node": { kind: "file", size: 972_488, sha256: "d7fb5d5ad1f53b535cc63c077d22d15d095bc2ed7eb2043446b1bf05be82f431" },
  "cua_driver_abi.h": { kind: "file", size: 7_762, sha256: "e952620e41ac81b2d900886c7b0a24ebc6268a4edb8df88cc9971ae34af4ba0d" },
};

// electron-builder copies these directories directly, outside the executable stage.
const X11_NOTICES = {
  "cua-driver-modified": {
    "LICENSE.md": "c0779290c1d4783169aa3dbfb55feb505e563ef8a004bbf55298ceffcfbda8d9",
    "SBOM.cdx.json": "3bfec849eead1d5de9f6fdbdb06764f7ffeac62da8f637852e8816470a1baa49",
    "THIRD_PARTY_NOTICES.md": "7dbe56fb55eacd0eab93e4e677400256ca61685a73b52a6ff9dbbc4972152be6",
  },
  "cua-driver-previous": {
    "Inter-OFL-1.1.txt": "ecfea75d8a36217d19528567070745a516072ffe907c9fffecbab92eb3b6fc59",
    "LICENSE.md": "c0779290c1d4783169aa3dbfb55feb505e563ef8a004bbf55298ceffcfbda8d9",
    "SBOM.cdx.json": "2a3db12843936a83968956b2315a06012e4634a4f6d51ce8c50863dc5b889dcc",
    "THIRD_PARTY_LICENSES.html": "593f22de4a4ae5ad19c2166914a06b61de861515c6eee728b196b6501442df2c",
    "THIRD_PARTY_NOTICES.md": "d576e873a975c0067e718a280f2460328f9b43c3371320ec43b02e650c130df2",
  },
};

async function verifyX11Files(directory, pins, executable = false) {
  const root = await lstat(directory);
  if (!root.isDirectory() || (executable && (root.mode & 0o7777) !== 0o755)
      || (await readdir(directory)).length !== Object.keys(pins).length) {
    throw new Error("Unexpected X11 directory layout: " + directory);
  }
  for (const [name, expected] of Object.entries(pins)) {
    const file = path.join(directory, name);
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || (executable && (stat.mode & 0o7777) !== 0o755)) {
      throw new Error("Invalid X11 file: " + name);
    }
    if (sha256(await readFile(file)) !== expected) throw new Error("CUA X11 checksum mismatch: " + name);
  }
}

async function validateX11Stage(directory) {
  await verifyX11Files(directory, X11_FILES, true);
  for (const [name, version] of [["cua-driver", "0.87.0"], ["cua-driver-previous", previous.version]]) {
    const file = path.join(directory, name);
    if (await binaryVersion(file) !== "cua-driver " + version) throw new Error("Unexpected X11 driver version");
    await validateBinaryManifest(file, version);
  }
}

export async function stageLinuxX11(rootDirectory, offline) {
  const stageDirectory = path.join(rootDirectory, "dist-native/cua-x11-x64");
  for (const [name, pins] of Object.entries(X11_NOTICES)) {
    await verifyX11Files(path.join(rootDirectory, "third_party", name), pins);
  }
  if (offline && process.env.MURAGE_CUA_DRIVER_DIR === undefined) return validateX11Stage(stageDirectory);
  const pin = { bytes: 34_174_016, sha256: X11_FILES["cua-driver"] };
  const driver = await modifiedDriver({
    name: "built-linux", pin, offline,
    archive: {
      tag: "driver-0.87.0-ttw.8",
      name: "cua-driver-0.87.0-ttw.8-linux-x86_64.tar.xz", bytes: 10_338_928,
      sha256: "424c38f6c0f7b160582ae507c048d3f9bc794c52f6b373c8dff7784e1dc47154",
    },
    extract: input => execFileSync("tar", ["-xJOf", "-", "cua-driver"], { input, maxBuffer: pin.bytes }),
  });
  const archive = await readVerifiedArchive({
    release: previous, offline, fetchImpl: globalThis.fetch, downloadTimeoutMs: 120_000,
    cachePath: path.join(rootDirectory, "node_modules/.cache/murage", previous.archiveName),
  });
  const pair = parseLinuxCuaArchive(archive, previous, previousMembers);
  const files = new Map([
    ["cua-driver", driver], ["cua-driver-previous", pair.get("cua-driver")], ["cua-cursor-theme", pair.get("cua-cursor-theme")],
  ]);
  await installStage(rootDirectory, stageDirectory, files, validateX11Stage);
}

export async function stageLinuxCua({
  rootDirectory,
  platform = process.platform,
  arch = process.arch,
  offline = false,
  archivePath,
  fetchImpl = globalThis.fetch,
  downloadTimeoutMs = 120_000,
  downloadAttempts,
  downloadRetryDelayMs,
  sleep,
} = {}) {
  if (platform !== "linux" || arch !== "x64") {
    throw new Error(`bundled CUA staging supports only linux/x64, received ${platform}/${arch}`);
  }
  if (!rootDirectory || !path.isAbsolute(rootDirectory)) {
    throw new Error("rootDirectory must be an absolute path");
  }
  // Linux local control spawns this reviewed CLI directly and deliberately
  // excludes the npm SDK's native .node/.so files. Do not couple the Linux
  // release pin to @trycua/cua-driver, which serves the separate macOS SDK
  // path and may advance independently.

  const stageDirectory = path.join(rootDirectory, "dist-native", "cua-linux-x64");
  const licenseDirectory = path.join(rootDirectory, "third_party", "cua-driver");
  if (offline) {
    try {
      await validateStagedRuntime(stageDirectory, { licenseDirectory });
      return { stageDirectory, source: "existing-stage", manifest: releaseManifest() };
    } catch {
      // An invalid stage is never trusted. A verified cache may still satisfy
      // an explicitly offline release build below.
    }
  }

  const cachePath = path.join(
    rootDirectory,
    "node_modules",
    ".cache",
    "murage",
    LINUX_CUA_RELEASE.archiveName,
  );
  const archive = await readVerifiedArchive({
    archivePath,
    cachePath,
    fetchImpl,
    offline,
    downloadTimeoutMs,
    downloadAttempts,
    downloadRetryDelayMs,
    sleep,
  });
  const files = parseLinuxCuaArchive(archive);

  await installStage(rootDirectory, stageDirectory, files, async temporary => {
    await mkdir(path.join(temporary, "licenses"), { mode: 0o755 });
    await chmod(path.join(temporary, "licenses"), 0o755);
    for (const name of LICENSE_FILES) {
      await copyFile(path.join(licenseDirectory, name), path.join(temporary, "licenses", name));
      await chmod(path.join(temporary, "licenses", name), 0o644);
    }
    await writeFile(path.join(temporary, "release.json"), `${JSON.stringify(releaseManifest(), null, 2)}\n`, {
      mode: 0o644,
      flag: "wx",
    });
    await validateStagedRuntime(temporary, { licenseDirectory });
  });
  return { stageDirectory, source: archivePath ? "archive" : "official-release", manifest: releaseManifest() };
}

async function installStage(rootDirectory, stageDirectory, files, validate) {
  const stageParent = path.dirname(stageDirectory);
  await mkdir(stageParent, { recursive: true });
  const temporary = await mkdtemp(path.join(stageParent, ".cua-"));
  const backup = `${stageDirectory}.previous`;
  let previousMoved = false;
  try {
    await chmod(temporary, 0o755);
    for (const [name, bytes] of files) {
      await writeFile(path.join(temporary, name), bytes, { mode: 0o755, flag: "wx" });
      await chmod(path.join(temporary, name), 0o755);
    }
    await validate(temporary);
    await safeWipe(backup, { within: rootDirectory });
    try {
      await rename(stageDirectory, backup);
      previousMoved = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    await rename(temporary, stageDirectory);
    if (previousMoved) await safeWipe(backup, { within: rootDirectory });
  } catch (error) {
    await safeWipe(temporary, { within: rootDirectory });
    if (previousMoved) {
      try {
        await rename(backup, stageDirectory);
      } catch {}
    }
    throw error;
  }
}

export async function buildCuaDisplay(root) {
  const display = path.join(root, "dist-native", "cua-x11.so");
  await run("cc", [
    "-std=gnu11", "-O2", "-Wall", "-Werror", "-fPIC", "-shared", "-Wl,-z,relro,-z,now",
    path.join(root, "native/cua-x11/display.c"), "-o", display, "-Wl,--no-as-needed", "-l:libdl.so.2",
  ]);
  verifyGlibcFloor((await run("objdump", ["-T", display])).stdout);
  verifyNeededLibraries((await run("readelf", ["-d", display])).stdout, ["libc.so.6", "libdl.so.2"]);
}
