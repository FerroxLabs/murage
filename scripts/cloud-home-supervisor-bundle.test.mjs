// SPDX-License-Identifier: AGPL-3.0-or-later
// The Cloud home slot supervisor bundle must load in node. deploy/cloud-home/build-image.sh built it with a plain esbuild
// call that inlined shared/win-hide-child-process.cjs, and every home crash-looped at load on
// 'Dynamic require of "node:child_process" is not supported'. These tests run the supervisor lines of build-image.sh
// themselves (in a scratch tree that links this checkout) and load the result in a child node process.
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { removeTempDir } from "../server/testing/cleanup.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const buildImage = readFileSync(join(root, "deploy", "cloud-home", "build-image.sh"), "utf8").split("\n");
const STARTED = "Home supervisor could not start; check the boot contract and volume permissions";

// The build:server step through the engine exclusion step: where build-image.sh makes dist-server.
function buildStep() {
  const start = buildImage.findIndex(line => line.includes("pnpm build:server"));
  const end = buildImage.findIndex(line => line.startsWith("node scripts/build-cloud-engine-exclusion.mjs"));
  expect(start, "build-image.sh lost its build:server step").toBeGreaterThan(-1);
  expect(end, "build-image.sh lost its engine exclusion step").toBeGreaterThan(start);
  return buildImage.slice(start + 1, end).filter(line => line.trim() && !line.trimStart().startsWith("#"));
}

async function withSupervisorBundle(check) {
  const dir = mkdtempSync(join(tmpdir(), "cloud-home-supervisor-"));
  try {
    for (const name of ["server", "shared", "node_modules"]) symlinkSync(join(root, name), join(dir, name), "dir");
    copyFileSync(join(root, "package.json"), join(dir, "package.json"));
    // Real copies: the scripts locate the checkout from their own path, which must be the scratch tree.
    mkdirSync(join(dir, "scripts"));
    for (const name of ["bundle-cloud-home-supervisor.mjs", "windows-hide-bundle-plugin.mjs", "cloud-home-bundle-load-check.mjs"]) {
      if (existsSync(join(root, "scripts", name))) copyFileSync(join(root, "scripts", name), join(dir, "scripts", name));
    }
    // build-image.sh runs `pnpm exec <bin>`: the shim runs the same installed binary from node_modules/.bin.
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "pnpm"), '#!/bin/sh\n[ "$1" = exec ] || exit 64\nshift\nbin=$1\nshift\nexec "$PWD/node_modules/.bin/$bin" "$@"\n');
    chmodSync(join(dir, "bin", "pnpm"), 0o755);
    const lines = buildStep().filter(line => line.includes("supervisor"));
    expect(lines.length, "build-image.sh builds no supervisor bundle").toBeGreaterThan(0);
    execFileSync("bash", ["-euo", "pipefail", "-c", lines.join("\n")], {
      cwd: dir, env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` }, stdio: "pipe", windowsHide: true,
    });
    // build:server stages both files before the supervisor bundle is loaded.
    for (const name of ["murage-exec", "murage-exec.shapes"]) {
      copyFileSync(join(root, "server", "drivers", name), join(dir, "dist-server", name));
    }
    await check(join(dir, "dist-server"));
  } finally { await removeTempDir(dir); }
}

describe("cloud home supervisor bundle (build-image.sh)", () => {
  it("imports in a child node process and reaches its start check with no secrets", async () => {
    await withSupervisorBundle(distServer => {
      const bundle = join(distServer, "cloud-home-supervisor.js");
      const imported = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(bundle).href)}); console.log("loaded");`],
        { env: { PATH: process.env.PATH }, encoding: "utf8", windowsHide: true });
      expect(imported.stderr).not.toContain("Dynamic require");
      expect({ status: imported.status, stdout: imported.stdout.trim() }).toEqual({ status: 0, stdout: "loaded" });
      // Run as the launcher runs it, without a role or a secrets descriptor: refused before any secrets read.
      const started = spawnSync(process.execPath, [bundle], { env: { PATH: process.env.PATH }, encoding: "utf8", windowsHide: true });
      expect({ status: started.status, stderr: started.stderr.trim() }).toEqual({ status: 1, stderr: STARTED });
      // The build's load-check mode stops after the main module check with its own line, before the role check.
      const loadCheck = spawnSync(process.execPath, [bundle], { env: { PATH: process.env.PATH, MURAGE_LOAD_CHECK: "1" }, encoding: "utf8", windowsHide: true });
      expect({ status: loadCheck.status, stdout: loadCheck.stdout.trim(), stderr: loadCheck.stderr }).toEqual({ status: 0, stdout: "cloud-home-supervisor load-ok", stderr: "" });
      // The installer stays a sibling file of the bundle, so the slot (and its release archive) carries it.
      expect(readFileSync(bundle, "utf8").startsWith('import "./shared/win-hide-child-process.mjs";')).toBe(true);
      for (const name of ["win-hide-child-process.mjs", "win-hide-child-process.cjs"]) {
        expect(readFileSync(join(distServer, "shared", name))).toEqual(readFileSync(join(root, "shared", name)));
      }
    });
  });

  it("build-image.sh runs the load check on both bundles before the rest of the build", () => {
    const step = buildStep();
    const bundled = step.findIndex(line => line.includes("supervisor"));
    const checked = step.indexOf("node scripts/cloud-home-bundle-load-check.mjs dist-server");
    expect(bundled).toBeGreaterThan(-1);
    expect(checked).toBeGreaterThan(bundled);
  });

  it("the load check passes only bundles that print their load-ok line, and refuses one that dies anywhere before it", async () => {
    const { checkCloudHomeBundles } = await import("./cloud-home-bundle-load-check.mjs");
    await withSupervisorBundle(distServer => {
      const supervisorFile = join(distServer, "cloud-home-supervisor.js");
      const supervisor = readFileSync(supervisorFile, "utf8");
      const head = 'import "./shared/win-hide-child-process.mjs";\n';
      const goodServer = head + 'console.log("server load-ok"); process.exit(0);\n';
      const indexFile = join(distServer, "index.js");
      writeFileSync(indexFile, goodServer);
      expect(checkCloudHomeBundles(distServer)).toEqual([]);
      // A throw in the server module graph after the banner.
      writeFileSync(indexFile, head + 'throw Error("broken server at module load");\n' + goodServer.slice(head.length));
      expect(checkCloudHomeBundles(distServer).join("\n")).toContain("dist-server/index.js did not print 'server load-ok'");
      writeFileSync(indexFile, goodServer);
      // The supervisor dies at load right after the banner.
      const [banner, ...rest] = supervisor.split("\n");
      writeFileSync(supervisorFile, [banner, 'throw Error(\'Dynamic require of "node:child_process" is not supported\');', ...rest].join("\n"));
      expect(checkCloudHomeBundles(distServer).join("\n")).toContain("dist-server/cloud-home-supervisor.js did not print 'cloud-home-supervisor load-ok'");
      // Main module detection broken: the supervisor exits 0 without doing anything.
      const main = "function isMainModule(argv1) {";
      expect(supervisor).toContain(main);
      writeFileSync(supervisorFile, supervisor.replace(main, `${main} return false;`));
      expect(checkCloudHomeBundles(distServer).join("\n")).toContain("did not print 'cloud-home-supervisor load-ok'");
      // A stub that only prints the could-not-start line.
      writeFileSync(supervisorFile, head + `console.error(${JSON.stringify(STARTED)}); process.exitCode = 1;\n`);
      expect(checkCloudHomeBundles(distServer).join("\n")).toContain("did not print 'cloud-home-supervisor load-ok'");
      writeFileSync(supervisorFile, supervisor);
      expect(checkCloudHomeBundles(distServer)).toEqual([]);
    });
  });
});
