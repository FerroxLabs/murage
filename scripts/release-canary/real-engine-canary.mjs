// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING R13E NEXT: the five real-engine canaries as one command per OS, on the RC's signed staged package. Run it
// from the repo root checked out at the RC sha, on that OS's canary machine, signed in to all five engines:
//   linux:  SHA=<rc> node scripts/release-canary/real-engine-canary.mjs Murage-<v>-x86_64.AppImage <receipts-dir>
//   darwin: SHA=<rc> node scripts/release-canary/real-engine-canary.mjs Murage-<v>-arm64.zip <receipts-dir>
//   win32:  SHA=<rc> node scripts/release-canary/real-engine-canary.mjs Murage-<v>-setup.exe <receipts-dir>
// Add --preflight to list the sign-ins still missing on this machine; it runs nothing.
// Each engine runs scripts/smoothness/real-engine.mjs, which unpacks this package itself and drives the unpacked app.
// Only the receipt and its evidence file (counts, no message text) are copied into <receipts-dir>; the kit stages that
// dir as real-engine-receipts and real-engine-receipts.mjs checks it before anything goes public.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ENGINES, prerequisites } from "../smoothness/real-engine.mjs";
import { PACKAGE_KINDS } from "./real-engine-receipts.mjs";

const REAL_ENGINE = fileURLToPath(new URL("../smoothness/real-engine.mjs", import.meta.url));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [packageArg, receiptsArg] = process.argv.slice(2).filter(arg => arg !== "--preflight");
  if (process.argv.includes("--preflight")) {
    let missing = 0;
    for (const engine of ENGINES) {
      const need = prerequisites(engine, process.env);
      missing += need.length;
      console.log(`${engine}: ${need.length ? `missing ${need.join("; ")}` : "ready"}`);
    }
    process.exit(missing ? 1 : 0);
  }
  const sha = process.env.SHA;
  const refuse = reason => { console.error(`::error::REAL-ENGINE CANARY: ${reason}`); process.exit(2); };
  if (!/^[0-9a-f]{40}$/.test(String(sha))) refuse("SHA is not the 40-hex RC sha");
  if (!packageArg || !receiptsArg) refuse("usage: SHA=<rc> real-engine-canary.mjs <staged package> <receipts-dir> [--preflight]");
  if (!PACKAGE_KINDS[process.platform]?.test(basename(packageArg))) refuse(`${basename(packageArg)} is not the ${process.platform} package`);
  const packageFile = resolve(packageArg), receipts = resolve(receiptsArg);
  mkdirSync(receipts, { recursive: true });
  for (const engine of ENGINES) {
    if ([`real-engine-${engine}.json`, `evidence-real-engine-${engine}.json`].some(file => existsSync(join(receipts, file)))) {
      refuse("use a receipt directory without earlier engine results");
    }
  }
  let failed = 0;
  for (const engine of ENGINES) {
    const out = mkdtempSync(join(tmpdir(), `real-engine-canary-${engine}-`));
    const env = { ...process.env, SMOOTH_PACKAGE_FILE: packageFile, TREE_SHA: sha, SMOOTH_OUT: out };
    delete env.GITHUB_SHA; delete env.SMOOTH_APP_DIR;
    const run = spawnSync(process.execPath, [REAL_ENGINE, engine], { env, stdio: "inherit" });
    for (const file of [`real-engine-${engine}.json`, `evidence-real-engine-${engine}.json`]) {
      if (existsSync(join(out, file))) copyFileSync(join(out, file), join(receipts, file));
    }
    if (run.status !== 0) { failed++; console.error(`REAL-ENGINE CANARY: ${engine} did not pass; private run output stays in ${out}`); }
  }
  console.log(`REAL-ENGINE CANARY: ${ENGINES.length - failed}/${ENGINES.length} engines passed on ${basename(packageFile)}; receipts in ${receipts}`);
  process.exit(failed ? 1 : 0);
}
