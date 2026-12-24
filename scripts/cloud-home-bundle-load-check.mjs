// SPDX-License-Identifier: AGPL-3.0-or-later
// Load check for the two Cloud home bundles, run by deploy/cloud-home/build-image.sh right after they are built.
// Usage: node scripts/cloud-home-bundle-load-check.mjs DIST_SERVER_DIR
// Both bundles run in load-check mode (MURAGE_LOAD_CHECK=1, empty environment otherwise). Each prints its load-ok line only
// after its whole module graph has loaded, and stops there:
//  - cloud-home-supervisor.js is started as the launcher starts it; the line comes after the main module check and before the
//    role, the tree or any secret is read (server/cloud-home/supervisor.ts).
//  - index.js is imported; the line comes right after the crash observer, before the lease or the data directory (server/index.ts).
// Anything else (a load error such as 'Dynamic require of "node:child_process" is not supported', a throw in any module, the
// supervisor's generic could-not-start line, a silent exit) stops the build.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const RELOCATED = 'import "./shared/win-hide-child-process.mjs";';
const LOAD_CHECK_ENV = { PATH: process.env.PATH ?? "", MURAGE_LOAD_CHECK: "1" };

export function checkCloudHomeBundles(distServer) {
  const dir = resolve(distServer);
  const problems = [];
  for (const name of ["win-hide-child-process.mjs", "win-hide-child-process.cjs"]) {
    if (!existsSync(join(dir, "shared", name))) problems.push(`dist-server/shared/${name} is missing`);
  }
  for (const name of ["cloud-home-supervisor.js", "index.js"]) {
    const file = join(dir, name);
    if (!existsSync(file)) { problems.push(`dist-server/${name} is missing`); continue; }
    const text = readFileSync(file, "utf8");
    if (!text.startsWith(RELOCATED)) problems.push(`dist-server/${name} does not start with the relocated Windows hide installer import`);
    if (text.includes("murage:windows-hide")) problems.push(`dist-server/${name} still names murage:windows-hide`);
  }
  if (problems.length) return problems;
  const importArgs = file => ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(file).href)});`];
  const installer = spawnSync(process.execPath, importArgs(join(dir, "shared", "win-hide-child-process.mjs")), { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
  if (installer.status !== 0) problems.push(`dist-server/shared/win-hide-child-process.mjs does not load: ${installer.stderr.trim()}`);
  const runs = [
    ["cloud-home-supervisor.js", "cloud-home-supervisor load-ok", [join(dir, "cloud-home-supervisor.js")]],
    ["index.js", "server load-ok", importArgs(join(dir, "index.js"))],
  ];
  for (const [name, loaded, args] of runs) {
    const run = spawnSync(process.execPath, args, { env: LOAD_CHECK_ENV, encoding: "utf8" });
    if (run.status !== 0 || run.stdout.trim().split("\n").at(-1) !== loaded) {
      problems.push(`dist-server/${name} did not print '${loaded}' (exit ${run.status ?? run.signal}): ${`${run.stdout}\n${run.stderr}`.trim()}`);
    }
  }
  return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkCloudHomeBundles(process.argv[2] ?? "dist-server");
  if (problems.length) {
    for (const problem of problems) console.error(`cloud-home bundle load check: ${problem}`);
    process.exit(1);
  }
  console.log("cloud-home bundle load check: supervisor and server bundles load");
}
