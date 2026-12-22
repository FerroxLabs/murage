// SPDX-License-Identifier: AGPL-3.0-or-later
// Builds the Cloud home slot supervisor (dist-server/cloud-home-supervisor.js) for deploy/cloud-home/build-image.sh.
// The supervisor imports shared/win-hide-child-process.mjs, whose CommonJS installer calls require('node:child_process').
// Inlined into this ESM bundle, that require hits esbuild's stub and node stops at load with
// 'Dynamic require of "node:child_process" is not supported'. windowsHideBundlePlugin keeps the installer external and
// copies it to dist-server/shared, the same way scripts/bundle-server.mjs builds dist-server/index.js.
// Usage: node scripts/bundle-cloud-home-supervisor.mjs [OUTFILE]   (default dist-server/cloud-home-supervisor.js)
import { build } from "esbuild";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsHideImport } from "../shared/win-hide-child-process.mjs";
import { windowsHideBundlePlugin } from "./windows-hide-bundle-plugin.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export async function bundleCloudHomeSupervisor(outfile = join(root, "dist-server", "cloud-home-supervisor.js")) {
  await build({
    entryPoints: [join(root, "server", "cloud-home", "supervisor.ts")],
    bundle: true,
    platform: "node",
    target: "node24",
    format: "esm",
    // The slot keeps its node_modules (pnpm install in build-image.sh), so packages stay external as before.
    packages: "external",
    outfile: resolve(outfile),
    banner: { js: windowsHideImport },
    plugins: [windowsHideBundlePlugin()],
    allowOverwrite: true,
    logLevel: "info",
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await bundleCloudHomeSupervisor(process.argv[2]);
