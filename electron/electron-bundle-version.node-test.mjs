// Electron/electron-builder pin (1.0.24 bump to Electron 45.5.0; builder 26.18.0). Pins and tests owner: q1024-bumpelectron;
// release packaging consumer: MAIN.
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
  assert.equal(builder("./package.json").version, pins["electron-builder"]?.version);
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
  assert.deepEqual(out.loaded, { engineExclusion: true, onnxruntime: true });
});
