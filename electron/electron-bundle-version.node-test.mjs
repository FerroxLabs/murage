// Electron/electron-builder pin (1.0.24 bump to Electron 45.5.0; builder 26.18.0; 1.0.26 Electron 45.6.1, then 45.7.0, then 45.8.1, then 45.8.2). Pins and tests
// owner: q1024-bumpelectron, then q1026-dep-electron (45.6.1 then 45.7.0 floor + pin-site table), then q1026-nodecve (45.8.1 + embedded
// Node security floor), then q1026-electron4582 (45.8.2 + bundled Chromium security floor); release packaging consumer: MAIN.
// electron-builder bundles whatever its own version resolution returns, so that is what is asserted here, not package.json
// text. electron/*.mjs now use Electron 45 APIs (Promise clipboard, ClipboardItem reads, "display-capture"), so a bundle
// below that major would break them at runtime. The real binary must run that version and load the N-API addons the app
// ships (engine-exclusion in the main process and the server, onnxruntime in the server) under its own Node ABI.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { after, test } from "node:test";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const builder = createRequire(require.resolve("electron-builder/package.json"));
const library = createRequire(builder.resolve("app-builder-lib/package.json"));
const pins = JSON.parse(readFileSync(new URL("../scripts/engine-versions.json", import.meta.url), "utf8")).engines;
const ELECTRON_API_MAJOR = 45;
// 1.0.26 engine sweep (npm latest, MAIN-RULING :19949): every Electron the app bundles or is tested against is at least this (Chromium 156.0.8078.159).
const ELECTRON_FLOOR = "45.8.2";
// The packaged server runs on Electron's own Node (ELECTRON_RUN_AS_NODE). Node's December 2026 security release fixes
// CVE-2026-143941/2/3/8 (all High, HTTP/2 and TLS) on the 24.x line in 24.24.0; Electron 45.7.0 embedded 24.23.0.
const NODE_SECURITY_FLOOR = "24.24.0";
// The built-in browser opens any web page in the bundled Chromium. Google's 17 December 2026 security update (17 fixes, one
// Critical: CVE-2026-155242) is 156.0.8078.159; Electron 45.8.1 embedded 156.0.8078.157.
const CHROMIUM_SECURITY_FLOOR = "156.0.8078.159";
const atLeast = (version, floor) => {
  const a = version.split(".").map(Number), b = floor.split(".").map(Number);
  for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};
const temp = [];
after(() => { for (const dir of temp.splice(0)) if (dir.startsWith(tmpdir())) rmSync(dir, { recursive: true, force: true }); });

test("electron-builder bundles the pinned Electron, at the API major electron/*.mjs is written for", async () => {
  // Run in a child: electron-builder logs to stdout, which the node test runner owns.
  const resolver = `require(${JSON.stringify(library.resolve("./out/electron/electronVersion.js"))}).getElectronVersion(${JSON.stringify(root)})`
    + `.then(v => process.stderr.write("BUNDLED " + v + "\\n"))`;
  const child = spawnSync(process.execPath, ["-e", resolver], { encoding: "utf8", timeout: 60_000 });
  const bundled = /^BUNDLED (\S+)$/m.exec(child.stderr ?? "")?.[1];
  assert.equal(bundled, pins.electron.version);
  assert.ok(Number(bundled.split(".")[0]) >= ELECTRON_API_MAJOR, `bundled Electron ${bundled} is below the API major ${ELECTRON_API_MAJOR}`);
  assert.ok(atLeast(bundled, ELECTRON_FLOOR), `bundled Electron ${bundled} is below the ${ELECTRON_FLOOR} floor`);
  assert.equal(builder("./package.json").version, pins["electron-builder"]?.version);
});

// Every place that names the Electron version names the one electron-builder bundles (fixtures pass electronVersion
// explicitly so the builder never resolves or downloads one; the release-gate image installs its own copy).
const read = (file) => readFileSync(path.join(root, file), "utf8");
const all = (file, re) => [...read(file).matchAll(re)].map((m) => m[1]);
const sacElectron = JSON.parse(read("scripts/windows-sac-allowlist.json")).files.filter((row) => row.component === "electron");
const SITES = [
  ["package.json devDependencies", () => [JSON.parse(read("package.json")).devDependencies.electron.replace(/^\^/, "")]],
  ["pnpm-lock.yaml root importer", () => all("pnpm-lock.yaml", /^      electron:\n        specifier: \^?[^\n]+\n        version: ([0-9.]+)$/gm)],
  ["scripts/engine-versions.json", () => [pins.electron.version]],
  ["scripts/release-gate/test-image.Dockerfile", () => all("scripts/release-gate/test-image.Dockerfile", /electron@([0-9.]+)/g)],
  ["scripts/fixtures/windows-builder-config.mjs", () => all("scripts/fixtures/windows-builder-config.mjs", /electronVersion: "([^"]+)"/g)],
  ["scripts/windows-zip-feed.node-test.mjs", () => all("scripts/windows-zip-feed.node-test.mjs", /electronVersion: "([^"]+)"/g)],
  // The SAC rows are hashed from the bundled Electron's upstream win32-x64 archive; their receipt is that archive's SHA-256 as
  // published in the installed electron package's own checksums.json (no network needed).
  ["scripts/windows-sac-allowlist.json electron rows", () => sacElectron.map((row) => row.version), (bundled) => {
    const receipt = JSON.parse(readFileSync(require.resolve("electron/checksums.json"), "utf8"))[`electron-v${bundled}-win32-x64.zip`];
    for (const row of sacElectron) {
      assert.equal(row.sourceReceiptSha256, receipt, `${row.path}: receipt is not the electron-v${bundled}-win32-x64.zip SHA-256`);
      assert.ok(row.reason.startsWith(`Electron ${bundled} upstream archive SHA-256 ${receipt};`), `${row.path}: reason names another archive`);
    }
  }],
];
for (const [site, versions, archive] of SITES) test(`pin site names the bundled Electron: ${site}`, async () => {
  const { getElectronVersion } = library("./out/electron/electronVersion.js");
  const bundled = await getElectronVersion(root);
  const found = versions();
  assert.ok(found.length > 0, `${site}: no Electron version found`);
  for (const version of found) {
    assert.ok(atLeast(version, ELECTRON_FLOOR), `${site}: Electron ${version} is below the ${ELECTRON_FLOOR} floor`);
    assert.equal(version, bundled, `${site}: names Electron ${version}, electron-builder bundles ${bundled}`);
  }
  archive?.(bundled);
});

test("the bundled Electron binary runs a Node at or above the December 2026 security release", { timeout: 60_000 }, () => {
  const run = spawnSync(require("electron"), ["-p", "JSON.stringify(process.versions)"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  const versions = JSON.parse(/^\{.*\}$/m.exec(run.stdout ?? "")?.[0] ?? "{}");
  assert.equal(versions.electron, pins.electron.version, `${run.stdout}\n${run.stderr}`);
  assert.ok(atLeast(versions.node, NODE_SECURITY_FLOOR), `the bundled Electron ${versions.electron} runs Node ${versions.node}, below the ${NODE_SECURITY_FLOOR} security release`);
});

test("the bundled Electron binary carries a Chromium at or above the 17 December 2026 security release", { timeout: 60_000 }, () => {
  const run = spawnSync(require("electron"), ["-p", "JSON.stringify(process.versions)"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  const versions = JSON.parse(/^\{.*\}$/m.exec(run.stdout ?? "")?.[0] ?? "{}");
  assert.match(versions.chrome ?? "", /^\d+\.\d+\.\d+\.\d+$/, `${run.stdout}\n${run.stderr}`);
  assert.ok(atLeast(versions.chrome, CHROMIUM_SECURITY_FLOOR), `the bundled Electron ${versions.electron} carries Chromium ${versions.chrome}, below the ${CHROMIUM_SECURITY_FLOOR} security release`);
});

const cc = process.platform === "linux" ? spawnSync("which", ["cc"], { encoding: "utf8" }).stdout.trim() : "";
test("the Electron binary runs the pinned version and loads the shipped N-API addons under its Node ABI", { skip: !cc && "needs a C compiler on Linux", timeout: 180_000 }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "electron-abi-")); temp.push(dir);
  const addon = path.join(dir, "engine-exclusion.node");
  const headers = path.resolve(path.dirname(realpathSync(process.execPath)), "../include/node");
  execFileSync(cc, ["-std=c11", "-D_GNU_SOURCE", "-O2", "-fPIC", "-shared", "-DNAPI_VERSION=9", "-I", headers,
    path.join(root, "native/engine-exclusion/exclusion.c"), path.join(root, "native/engine-exclusion/meter.c"), "-o", addon], { timeout: 120_000 });
  const transformers = createRequire(path.join(realpathSync(path.join(root, "node_modules/@huggingface/transformers")), "package.json"));
  const onnx = path.join(path.dirname(transformers.resolve("onnxruntime-node/package.json")), "bin/napi-v6/linux", process.arch, "onnxruntime_binding.node");
  const probe = `const out={electron:process.versions.electron,modules:process.versions.modules,napi:process.versions.napi,loaded:{}};
for(const [k,f] of Object.entries(${JSON.stringify({ engineExclusion: addon, onnxruntime: onnx })})){try{const x={exports:{}};process.dlopen(x,f);out.loaded[k]=Object.keys(x.exports).length>0}catch(e){out.loaded[k]=String(e.message).slice(0,200)}}
console.log("ABI "+JSON.stringify(out));`;
  const run = spawnSync(require("electron"), ["-e", probe], { encoding: "utf8", timeout: 60_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  const line = /^ABI (.*)$/m.exec(run.stdout ?? "");
  assert.ok(line, `${run.stdout}\n${run.stderr}`);
  const out = JSON.parse(line[1]);
  assert.equal(out.electron, pins.electron.version);
  assert.ok(atLeast(out.electron, ELECTRON_FLOOR), `the Electron binary runs ${out.electron}, below the ${ELECTRON_FLOOR} floor`);
  assert.deepEqual(out.loaded, { engineExclusion: true, onnxruntime: true });
});
