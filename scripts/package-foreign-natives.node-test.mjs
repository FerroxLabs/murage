// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DESIGN-WINPACK-1025 Step 1: each package copies dist-server/node_modules through electron-builder's own
// extraResources matcher and copier (app-builder-lib platformPackager), and drops what that package can never load:
// onnxruntime-node and sharp binaries of other platforms and arches, type declarations and .turbo build logs. The
// native files the package does load, licence files and run-time .ts sources are kept, and so are the package.json
// and licence of @types packages: scripts/whatsapp-inventory.mjs --check walks image-q's declared @types/node.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { parse } from "yaml";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

const builderRequire = createRequire(fs.realpathSync("node_modules/electron-builder/package.json"));
const appBuilderOut = path.dirname(builderRequire.resolve("app-builder-lib/out/fileMatcher.js"));
const { getFileMatchers, copyFiles } = builderRequire(path.join(appBuilderOut, "fileMatcher.js"));
const { expandMacro } = builderRequire(path.join(appBuilderOut, "util/macroExpander.js"));

const ORT = "onnxruntime-node/bin/napi-v6";
const SHARP = "0.35.5";
// Paths as staged for 1.0.24 (every platform's binaries are staged on every build host).
const ORT_NATIVES = {
  "darwin/arm64": ["onnxruntime_binding.node", "libonnxruntime.1.30.0.dylib"],
  "linux/arm64": ["onnxruntime_binding.node", "libonnxruntime.so.1"],
  "linux/x64": ["onnxruntime_binding.node", "libonnxruntime.so.1"],
  "win32/arm64": ["onnxruntime_binding.node", "onnxruntime.dll", "DirectML.dll", "dxcompiler.dll", "dxil.dll"],
  "win32/x64": ["onnxruntime_binding.node", "onnxruntime.dll", "DirectML.dll", "dxcompiler.dll", "dxil.dll"],
};
const SHARP_PACKAGES = {
  "sharp-win32-x64": [`lib/sharp-win32-x64-${SHARP}.node`, "lib/libvips-42.dll", "lib/libvips-cpp-8.18.7.dll", "package.json", "LICENSE"],
  "sharp-win32-arm64": [`lib/sharp-win32-arm64-${SHARP}.node`, "lib/libvips-42.dll", "lib/libvips-cpp-8.18.7.dll", "package.json", "LICENSE"],
  "sharp-linux-x64": [`lib/sharp-linux-x64-${SHARP}.node`, "package.json", "LICENSE"],
  "sharp-linux-arm64": [`lib/sharp-linux-arm64-${SHARP}.node`, "package.json", "LICENSE"],
  "sharp-libvips-linux-x64": ["lib/libvips-cpp.so.8.18.7", "package.json", "lib/glib-2.0/include/glibconfig.h"],
  "sharp-libvips-linux-arm64": ["lib/libvips-cpp.so.8.18.7", "package.json"],
  "sharp-darwin-arm64": [`lib/sharp-darwin-arm64-${SHARP}.node`, "package.json"],
  "sharp-darwin-x64": [`lib/sharp-darwin-x64-${SHARP}.node`, "package.json"],
  "sharp-libvips-darwin-arm64": ["lib/libvips-cpp.8.18.7.dylib", "package.json"],
  "sharp-libvips-darwin-x64": ["lib/libvips-cpp.8.18.7.dylib", "package.json"],
};
// Kept on every platform: code, licence texts (including inside a package that also ships declarations), run-time
// .ts sources that are not declarations, and sharp's shared JS package.
const COMMON = ["onnxruntime-node/package.json", "onnxruntime-node/LICENSE", "onnxruntime-node/dist/index.js", "@img/colour/index.cjs",
  "@img/colour/LICENSE.md", "zod/index.js", "zod/LICENSE", "zod/src/v4/core/util.ts", "music-metadata/lib/core.js", "@jimp/core/LICENSE",
  "@jimp/core/dist/commonjs/index.js", "baileys/lib/index.js", "baileys/node_modules/long/index.js", "typed-data/types/schema.json",
  "@types/node/package.json", "@types/node/LICENSE", "image-q/node_modules/@types/node/package.json", "image-q/node_modules/@types/node/LICENSE"];
const DECLARATIONS = ["zod/index.d.ts", "zod/index.d.cts", "music-metadata/lib/core.d.ts", "image-q/dist/types/image-q.d.mts",
  "@types/node/index.d.ts", "@types/node/fs/promises.d.ts", "image-q/node_modules/@types/node/index.d.ts"];
const TURBO_LOGS = ["@jimp/core/.turbo/turbo-build.log", "@jimp/utils/.turbo/turbo-build.log"];

const fixture = [...COMMON, ...DECLARATIONS, ...TURBO_LOGS,
  ...Object.entries(ORT_NATIVES).flatMap(([dir, names]) => names.map(name => `${ORT}/${dir}/${name}`)),
  ...Object.entries(SHARP_PACKAGES).flatMap(([pkg, names]) => names.map(name => `@img/${pkg}/${name}`))];

// One row per package electron-builder.yml builds: platform section, arch, and the natives that package loads.
const TARGETS = [
  { section: "win", platform: "win32", arch: "x64", ort: "win32/x64", sharp: ["sharp-win32-x64"] },
  { section: "linux", platform: "linux", arch: "x64", ort: "linux/x64", sharp: ["sharp-linux-x64", "sharp-libvips-linux-x64"] },
  { section: "mac", platform: "darwin", arch: "arm64", ort: "darwin/arm64", sharp: ["sharp-darwin-arm64", "sharp-libvips-darwin-arm64"] },
  // Intel Macs have no onnxruntime-node binding; memory runs on onnxruntime-web there (electron/harness-resources.mjs).
  { section: "mac", platform: "darwin", arch: "x64", ort: null, sharp: ["sharp-darwin-x64", "sharp-libvips-darwin-x64"] },
];
const ownNatives = target => [...(target.ort ? ORT_NATIVES[target.ort].map(name => `${ORT}/${target.ort}/${name}`) : []),
  ...target.sharp.flatMap(pkg => SHARP_PACKAGES[pkg].map(name => `@img/${pkg}/${name}`))];
const isNative = file => file.startsWith(`${ORT}/`) || /^@img\/sharp-/.test(file);

let root;
const copied = new Map();

function listFiles(dir, base = dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full, base) : [path.relative(base, full).split(path.sep).join("/")];
  }).sort();
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "package-foreign-natives-"));
  const src = path.join(root, "app");
  for (const file of fixture) {
    fs.mkdirSync(path.dirname(path.join(src, "dist-server/node_modules", file)), { recursive: true });
    fs.writeFileSync(path.join(src, "dist-server/node_modules", file), file);
  }
  const config = parse(fs.readFileSync("electron-builder.yml", "utf8"));
  for (const target of TARGETS) {
    const appOutDir = path.join(root, `${target.section}-${target.arch}`);
    // The same call platformPackager makes for extraResources: top-level entries plus the platform section's.
    const matchers = getFileMatchers(config, "extraResources", path.join(appOutDir, "resources"), {
      macroExpander: pattern => expandMacro(pattern, target.arch, { productName: "Murage", productFilename: "Murage", version: "0.0.0" }, { os: target.section }),
      customBuildOptions: config[target.section], globalOutDir: path.join(root, "out"), defaultSrc: src,
    }).filter(matcher => matcher.to === path.join(appOutDir, "resources", "server/node_modules"));
    await copyFiles(matchers, null);
    copied.set(target, listFiles(path.join(appOutDir, "resources/server/node_modules")));
  }
});

after(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); });

test("each package ships no onnxruntime or sharp binary built for another platform or arch", () => {
  for (const target of TARGETS) {
    const own = new Set(ownNatives(target));
    assert.deepEqual({ target: `${target.platform}-${target.arch}`, foreign: copied.get(target).filter(file => isNative(file) && !own.has(file)) }, { target: `${target.platform}-${target.arch}`, foreign: [] });
  }
});

test("each package keeps every native file it loads (a filter that drops its own arch is RED)", () => {
  for (const target of TARGETS) {
    assert.deepEqual({ target: `${target.platform}-${target.arch}`, missing: ownNatives(target).filter(file => !copied.get(target).includes(file)) }, { target: `${target.platform}-${target.arch}`, missing: [] });
  }
});

test("no package ships type declarations", () => {
  for (const target of TARGETS) {
    assert.deepEqual({ target: `${target.platform}-${target.arch}`, declarations: copied.get(target).filter(file => DECLARATIONS.includes(file)) }, { target: `${target.platform}-${target.arch}`, declarations: [] });
  }
});

test("no package ships .turbo build logs", () => {
  for (const target of TARGETS) {
    assert.deepEqual({ target: `${target.platform}-${target.arch}`, logs: copied.get(target).filter(file => TURBO_LOGS.includes(file)) }, { target: `${target.platform}-${target.arch}`, logs: [] });
  }
});

test("every package keeps code, licence texts, run-time .ts sources and @types package manifests", () => {
  for (const target of TARGETS) {
    assert.deepEqual({ target: `${target.platform}-${target.arch}`, missing: COMMON.filter(file => !copied.get(target).includes(file)) }, { target: `${target.platform}-${target.arch}`, missing: [] });
  }
});
