// The Mac build takes the computer-use driver only from the pinned release file: its SHA-256 is compared before the file is started,
// copied or signed, whether it comes from the cache, from CUA_DRIVER_PATH or from the download. The real script runs as its own process
// in a throwaway repository. A preload says "darwin" and sends the script's fixed paths (/Applications, lipo, codesign, tar) into that
// folder; stand-in drivers are shell scripts that leave a mark when they are started.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { removeTempDirSync } from "../server/testing/cleanup.ts";
import { CUA_DRIVER_RELEASE } from "./cua-driver-pin.mjs";

const SCRIPTS = import.meta.dirname;
const VERSION = JSON.parse(fs.readFileSync(path.join(SCRIPTS, "..", "package.json"), "utf8")).dependencies["@trycua/cua-driver"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const boxes = [];
afterEach(() => { for (const box of boxes.splice(0)) removeTempDirSync(box); });

function write(file, bytes, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  fs.chmodSync(file, mode);
  return file;
}

/** A throwaway repository whose pins name fixture files; `driver(name)` is a stand-in of the right version that marks its own start. */
function repository() {
  const box = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "murage-cua-mac-")));
  boxes.push(box);
  const root = path.join(box, "repo");
  const started = path.join(box, "started");
  fs.mkdirSync(started);
  const driver = (name) => `#!/bin/sh\n: > '${path.join(started, name)}'\necho 'cua-driver ${VERSION}'\n`;
  const official = driver("official");
  write(path.join(box, "pack", "cua-driver"), official, 0o755);
  execFileSync("tar", ["-czf", path.join(box, "release.tar.gz"), "-C", path.join(box, "pack"), "cua-driver"]);
  const archive = fs.readFileSync(path.join(box, "release.tar.gz"));

  for (const file of ["cua-mac-arches.mjs", "download-retry.mjs"]) write(path.join(root, "scripts", file), fs.readFileSync(path.join(SCRIPTS, file)));
  fs.symlinkSync(path.join(SCRIPTS, "..", "server"), path.join(root, "server"));
  // The real files with only the pinned digests replaced by those of the fixtures.
  const repin = (text, from, to) => { expect(text).toContain(from); return text.replaceAll(from, to); };
  const pin = fs.readFileSync(path.join(SCRIPTS, "cua-driver-pin.mjs"), "utf8");
  write(path.join(root, "scripts", "cua-driver-pin.mjs"), repin(pin, /sha256: "([0-9a-f]{64})"/.exec(pin)[1], sha256(archive)));
  const record = `cua-driver-${VERSION}-provenance.json`;
  const provenance = fs.readFileSync(path.join(SCRIPTS, record), "utf8");
  const pinned = JSON.parse(provenance).packages.find((entry) => entry.executable).executable.sha256;
  let recordText = repin(provenance, pinned, sha256(official));
  for (const arch of ["arm64", "x64"]) {
    for (const { name, sha256: from } of JSON.parse(provenance).packages.find((entry) => entry.target === `darwin-${arch}`).files) {
      write(path.join(root, "node_modules", "@trycua", `cua-driver-darwin-${arch}`, name), `${arch} ${name}`);
      recordText = repin(recordText, from, sha256(`${arch} ${name}`));
    }
  }
  write(path.join(root, "scripts", record), recordText);
  fs.copyFileSync(path.join(SCRIPTS, "prepare-cua.mjs"), path.join(root, "scripts", "prepare-cua.mjs"));

  const sdk = path.join(root, "node_modules", "@trycua", "cua-driver");
  write(path.join(sdk, "package.json"), JSON.stringify({ name: "@trycua/cua-driver", version: VERSION, type: "module", exports: "./dist/index.js" }));
  write(path.join(sdk, "dist", "index.js"), "");
  // Bundling the SDK is not what is under test.
  write(path.join(root, "node_modules", "esbuild", "package.json"), JSON.stringify({ name: "esbuild", version: "0.0.0", type: "module", exports: "./index.js" }));
  write(path.join(root, "node_modules", "esbuild", "index.js"), `import fs from "node:fs"; export const build = async ({ outfile }) => fs.writeFileSync(outfile, "function resolveLibPath(opts) {\\n}\\n");`);

  write(path.join(box, "bin", "lipo"), "#!/bin/sh\necho 'x86_64 arm64'\n", 0o755);
  // Signing changes the file, as the real tool does.
  write(path.join(box, "bin", "codesign"), `#!/bin/sh\nfor file; do :; done\necho "$file" >> '${path.join(box, "signed")}'\necho '# signed' >> "$file"\n`, 0o755);
  const preload = write(path.join(box, "preload.mjs"), `import fs from "node:fs"; import promises from "node:fs/promises"; import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module"; import { promisify } from "node:util";
const box = ${JSON.stringify(box)};
const to = (file) => typeof file !== "string" ? file : file.startsWith("/Applications/") ? box + file
  : file === "/usr/bin/lipo" || file === "/usr/bin/codesign" ? box + "/bin/" + file.slice(9) : file === "/usr/bin/tar" ? "tar" : file;
Object.defineProperty(process, "platform", { value: "darwin" });
const exec = promisify(child.execFile);
child.execFile = Object.assign(() => { throw new Error("unexpected callback form"); }, { [promisify.custom]: (file, ...rest) => exec(to(file), ...rest) });
for (const name of ["existsSync", "readFileSync", "statSync", "copyFileSync"]) { const real = fs[name]; fs[name] = (file, ...rest) => real(to(file), ...rest); }
for (const name of ["readFile", "stat", "copyFile", "access"]) { const real = promises[name]; promises[name] = (file, ...rest) => real(to(file), ...rest); }
globalThis.fetch = async (url) => { fs.appendFileSync(box + "/fetched", url + "\\n"); return new Response(fs.readFileSync(box + "/release.tar.gz")); };
syncBuiltinESMExports();
`);
  const lines = (name) => { try { return fs.readFileSync(path.join(box, name), "utf8").trim().split("\n"); } catch { return []; } };
  return {
    box, driver, official,
    pin: sha256(official),
    cached: path.join(root, "node_modules", ".cache", "murage", `cua-driver-${VERSION}`, "cua-driver"),
    installed: path.join(box, "Applications", "CuaDriver.app", "Contents", "MacOS", "cua-driver"),
    staged: (arch) => path.join(root, "dist-native", arch, "cua-driver"),
    run(env = {}) {
      for (const name of ["signed", "fetched"]) fs.rmSync(path.join(box, name), { force: true });
      const { CUA_DRIVER_PATH: _path, MURAGE_CUA_ARCHES: _arches, MURAGE_PACKAGE_DOWNLOAD_CACHE: _cache, ...inherited } = process.env;
      const child = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, path.join(root, "scripts", "prepare-cua.mjs")], {
        cwd: root, encoding: "utf8", env: { ...inherited, MURAGE_PACKAGE_MIRROR_BASE: "off", ...env },
      });
      return { ok: child.status === 0, stderr: child.stderr, started: fs.readdirSync(started), signed: lines("signed"), downloads: lines("fetched").length };
    },
  };
}
const SIGNED = "# signed\n";

it.each([
  ["cached", (repo) => { write(repo.cached, repo.driver("wrong"), 0o755); return {}; }],
  ["supplied", (repo) => ({ CUA_DRIVER_PATH: write(path.join(repo.box, "elsewhere", "cua-driver"), repo.driver("wrong"), 0o755) })],
])("a wrong %s driver that names the right version is never started, copied or signed, and the build stops with the expected digest", (_source, place) => {
  const repo = repository();
  const result = repo.run(place(repo));
  expect(result.started).toEqual([]);
  expect(result.signed).toEqual([]);
  expect(result.ok).toBe(false);
  expect(result.stderr).toContain(`expected ${repo.pin}, got ${sha256(repo.driver("wrong"))}`);
  for (const arch of ["arm64", "x64"]) expect(fs.existsSync(repo.staged(arch))).toBe(false);
});

// The driver inside CuaDriver.app is signed as part of that app, so even the one of the same release has another digest than the release file.
it("an installed CuaDriver.app is never started or shipped; the build takes the release file", () => {
  const repo = repository();
  write(repo.installed, repo.driver("installed"), 0o755);
  const result = repo.run();
  expect(result.started).toEqual(["official"]);
  expect(result.ok, result.stderr).toBe(true);
  for (const arch of ["arm64", "x64"]) expect(fs.readFileSync(repo.staged(arch), "utf8")).toBe(repo.official + SIGNED);
});

it("a second run on a prepared folder starts again from the checked original, not from the signed copy", () => {
  const repo = repository();
  const first = repo.run();
  expect(first.ok, first.stderr).toBe(true);
  expect(first.downloads).toBe(1);
  expect(sha256(fs.readFileSync(repo.cached))).toBe(repo.pin);
  const second = repo.run();
  expect(second.ok, second.stderr).toBe(true);
  expect(second.downloads).toBe(0);
  for (const arch of ["arm64", "x64"]) expect(fs.readFileSync(repo.staged(arch), "utf8")).toBe(repo.official + SIGNED);
});

it("the pinned file is accepted from CUA_DRIVER_PATH, its signed copy is not", () => {
  const repo = repository();
  const supplied = repo.run({ CUA_DRIVER_PATH: write(path.join(repo.box, "elsewhere", "cua-driver"), repo.official, 0o755) });
  expect(supplied.ok, supplied.stderr).toBe(true);
  expect(supplied.downloads).toBe(0);
  const signedCopy = repo.run({ CUA_DRIVER_PATH: repo.staged("arm64") });
  expect(signedCopy.ok).toBe(false);
  expect(signedCopy.signed).toEqual([]);
  expect(signedCopy.stderr).toContain(`expected ${repo.pin}, got ${sha256(repo.official + SIGNED)}`);
});

it("a bare name in CUA_DRIVER_PATH starts the checked file here, not one of that name in PATH", () => {
  const repo = repository();
  write(path.join(repo.cached, "..", "..", "..", "..", "..", "cua-driver"), repo.official, 0o755);
  write(path.join(repo.box, "elsewhere", "cua-driver"), repo.driver("wrong"), 0o755);
  const result = repo.run({ CUA_DRIVER_PATH: "cua-driver", PATH: `${path.join(repo.box, "elsewhere")}${path.delimiter}${process.env.PATH}` });
  expect(result.started).toEqual(["official"]);
  expect(result.ok, result.stderr).toBe(true);
});

it("the Mac SDK and universal release match the official 0.87.0 checksum", () => {
  expect({ sdk: VERSION, ...CUA_DRIVER_RELEASE }).toEqual({
    sdk: "0.87.0", version: "0.87.0", file: "cua-driver-rs-0.87.0-darwin-universal-binary.tar.gz",
    url: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.87.0/cua-driver-rs-0.87.0-darwin-universal-binary.tar.gz",
    sha256: "e76bb4bda0a75246a23b89bf8145975d622545f9a0c79b6e00ef2eba7d34a24d",
  });
});
