// The pinned files the signed macOS job downloads, fetched on another runner first.
//
//   node scripts/mac-build-inputs.mjs stage <dir>             (release.yml job mac-inputs, Ubuntu)
//   node scripts/mac-build-inputs.mjs admit <dir> <cacheRoot> (release.yml job mac)
//
// `stage` downloads every input into <dir>. `admit` copies the ones that match their pinned SHA-256 into the
// caches the macOS steps already read. A missing or wrong file is left out, so its step downloads it itself.
// Nothing here is trusted later: every step checks the pin again when it reads its cache.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKUP_AGE_PINS } from "../shared/backup-age-pins.mjs";
import { RESTIC_PINS } from "../shared/backup-restic-pin.mjs";
import { browserBundleSpec } from "../server/browser-bundle-release.ts";
import { CUA_DRIVER_RELEASE, PREVIOUS_CUA_RELEASE } from "./cua-driver-pin.mjs";
import { fetchPinned } from "./download-retry.mjs";
import { BUILD_INPUTS, fetchBuildInput } from "./fetch-build-input.mjs";
import { CLOUDFLARED_ASSETS, cloudflaredAssetUrl } from "./prepare-cloudflared.mjs";
import { FUIGO_ASSETS, registryBytes, tarballName } from "./prepare-fuigo.mjs";
import { modelFileUrl } from "./stage-memory-model.mjs";

const TARGETS = ["darwin-arm64", "darwin-x64"];
const MODEL = JSON.parse(readFileSync(new URL("../shared/memory-model-manifest.json", import.meta.url), "utf8"));
const sha256Of = bytes => createHash("sha256").update(bytes).digest("hex");
const bodyOf = async response => {
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
};

/** Every staged input: its path below the cache root, its pin, and the download its own build step uses. */
export function macBuildInputs() {
  // Named by sha256, the layout of MURAGE_PACKAGE_DOWNLOAD_CACHE.
  const tool = (url, sha256) => ({ path: `package-tool-cache/${sha256}`, sha256,
    fetch: async () => bodyOf(await fetchPinned(url, { redirect: "follow" }, { sha256, timeoutMs: 180_000 })) });
  const pinned = (path, url, { sha256, bytes }) => ({ path, sha256,
    fetch: async () => bodyOf(await fetchBuildInput(url, { sha256, bytes, timeoutMs: 300_000 })) });
  const android = BUILD_INPUTS.D074;
  return [
    ...MODEL.files.map(file => pinned(`memory-model-cache/${MODEL.revision}/${file.path}`, modelFileUrl(MODEL, file), file)),
    ...TARGETS.flatMap(target => [
      tool(BACKUP_AGE_PINS[target].url, BACKUP_AGE_PINS[target].archiveSha256),
      tool(RESTIC_PINS[target].url, RESTIC_PINS[target].archiveSha256),
      tool(cloudflaredAssetUrl(CLOUDFLARED_ASSETS[target]), CLOUDFLARED_ASSETS[target].sha256),
      { path: `fuigo-archives/${tarballName(target)}`, sha256: FUIGO_ASSETS[target].tarballSha256,
        fetch: () => registryBytes(target, { archiveDirectory: "" }) },
      ...[browserBundleSpec(target).engine, browserBundleSpec(target).chrome]
        .map(asset => pinned(`browser-archives/${asset.asset}`, asset.url, asset)),
    ]),
    tool(CUA_DRIVER_RELEASE.url, CUA_DRIVER_RELEASE.sha256),
    tool(PREVIOUS_CUA_RELEASE.url, PREVIOUS_CUA_RELEASE.sha256),
    pinned(`package-tool-cache/${android.sha256}`, android.urls[0], android),
  ];
}

function writeWhole(file, bytes) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.part`, bytes);
  renameSync(`${file}.part`, file);
}

/** Download all inputs at once, so one stuck host does not hold back the others. Returns the paths that failed. */
export async function stageInputs(directory, inputs = macBuildInputs()) {
  const failed = [];
  await Promise.all(inputs.map(async input => {
    try {
      const bytes = await input.fetch();
      if (sha256Of(bytes) !== input.sha256) throw new Error("SHA-256 mismatch");
      writeWhole(join(directory, input.path), bytes);
      console.log(`staged ${input.path}`);
    } catch (error) {
      failed.push(input.path);
      console.log(`::warning::${input.path} was not staged; the macOS job downloads it itself: ${error.message}`);
    }
  }));
  return failed;
}

/** Copy the staged inputs that match their pins into the caches. Returns the paths admitted. */
export function admitInputs(directory, cacheRoot, inputs = macBuildInputs()) {
  const admitted = [];
  for (const { path, sha256 } of inputs) {
    let bytes;
    try {
      const file = join(directory, path);
      if (!lstatSync(file).isFile()) throw new Error("not a regular file");
      bytes = readFileSync(file);
      if (sha256Of(bytes) !== sha256) throw new Error("SHA-256 mismatch");
    } catch (error) {
      console.log(`::warning::${path} is not usable (${error.code ?? error.message}); its build step downloads it`);
      continue;
    }
    writeWhole(join(cacheRoot, path), bytes);
    admitted.push(path);
  }
  console.log(`${admitted.length} of ${inputs.length} staged macOS build inputs match their pins`);
  return admitted;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, directory, cacheRoot] = process.argv.slice(2);
  if (command === "stage" && directory && !cacheRoot) process.exitCode = (await stageInputs(resolve(directory))).length ? 1 : 0;
  else if (command === "admit" && directory && cacheRoot) admitInputs(resolve(directory), resolve(cacheRoot));
  else { console.error("usage: mac-build-inputs.mjs stage <dir> | admit <dir> <cacheRoot>"); process.exitCode = 2; }
}
