// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING R13E H1 (owner q1026-realengine): the receipt checker runs right before anything goes public. Entry point:
// the real `node scripts/release-guard.mjs publish-prepared` (release.yml "Publish (only when asked to)") and `publish`
// commands, spawned on a copied guard with a recording `gh`. No receipts, no publish: refused before the draft=false PATCH.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempDirSync } from "../../server/testing/cleanup.ts";
import { custodyResponses, writeReceipts } from "./receipts-fixture.mjs";

const SHA = "c".repeat(40);
const REPO = "fixture/release";
const INSTALLER = "Murage-1.0.19-x64-setup.exe", INSTALLER_BYTES = "neutral installer";
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });

function publish(command, receipts, ci = custodyResponses(REPO, SHA)) {
  const root = mkdtempSync(join(tmpdir(), "real-engine-publish-")); roots.push(root);
  const scripts = join(root, "scripts"), bin = join(root, "bin"), assets = join(root, "assets");
  for (const dir of [join(scripts, "release-canary"), bin, assets, join(root, "infra/windows-signing/qualsign")]) mkdirSync(dir, { recursive: true });
  const here = name => fileURLToPath(new URL(name, import.meta.url));
  for (const name of ["release-guard.mjs", "release-ci-gate.mjs", "qualsign-release-exclusion.mjs"]) copyFileSync(here(`../${name}`), join(scripts, name));
  copyFileSync(here("./real-engine-receipts.mjs"), join(scripts, "release-canary/real-engine-receipts.mjs"));
  copyFileSync(here("../../infra/windows-signing/qualsign/refused-sha256.txt"), join(root, "infra/windows-signing/qualsign/refused-sha256.txt"));
  writeFileSync(join(scripts, "signal-release-prerequisites.mjs"), "export function assertSignalReleaseReady() {}\n");
  writeFileSync(join(assets, INSTALLER), INSTALLER_BYTES); writeFileSync(join(assets, "latest.yml"), "neutral feed");
  receipts?.(join(root, "real-engine-receipts"));
  const calls = join(root, "calls"), published = join(root, "published");
  // Use a real executable on Windows and avoid splitting a space-bearing interpreter path on POSIX.
  if (process.platform === "win32") copyFileSync(process.execPath, join(bin, "gh.exe"));
  else symlinkSync(process.execPath, join(bin, "gh"));
  writeFileSync(join(root, "gh.cjs"), `if (["gh", "gh.exe"].includes(require("node:path").basename(process.argv0))) {
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');const args=process.argv.slice(1); args[0]=path.basename(args[0]);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+'\\n');
const ci = ${JSON.stringify(ci)};
const endpoint = args.find(arg => arg.startsWith('repos/') && arg.includes('/actions/'));
if (endpoint) {
  if (process.env.GH_TOKEN !== 'fixture-read' || !(endpoint in ci)) process.exit(1);
  console.log(ci[endpoint]); process.exit(0);
}
if (process.env.GH_TOKEN !== 'fixture-write') process.exit(1);
if(args[args.indexOf('--method')+1]==='PATCH'){fs.writeFileSync(${JSON.stringify(published)},'prerelease');console.log('{}');process.exit(0);}
const assets=fs.readdirSync('assets').map(name=>({name,state:'uploaded',digest:'sha256:'+crypto.createHash('sha256').update(fs.readFileSync(path.join('assets',name))).digest('hex')}));
const live=fs.existsSync(${JSON.stringify(published)});
console.log('HTTP/2.0 200 OK\\n\\n'+JSON.stringify({id:7,tag_name:'v1.0.19',name:'Murage 1.0.19',draft:!live,prerelease:live,immutable:false,assets}));
process.exit(0); }
`);
  const result = spawnSync(process.execPath, [join(scripts, "release-guard.mjs"), command, ...(command === "publish" ? ["1.0.19", "7", "assets"] : [])], {
    cwd: root, encoding: "utf8", timeout: 30_000,
    env: { PATH: bin, NODE_OPTIONS: "--require=./gh.cjs", VERSION: "1.0.19", RELEASE_ID: "7", SHA, GITHUB_REPOSITORY: REPO, RUNNER_TEMP: root,
      GH_TOKEN: "fixture-write", RELEASE_CI_TOKEN: "fixture-read" } });
  const patches = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(args => args.includes("PATCH")) : [];
  return { status: result.status, err: result.stderr, published: existsSync(published), patches };
}
const five = over => dir => writeReceipts(dir, { sha: SHA, packageName: INSTALLER, packageBytes: INSTALLER_BYTES, ...over });

it.each(["publish-prepared", "publish"])("%s with no real-engine receipts is refused before the draft goes public", command => {
  const run = publish(command);
  expect(run.patches).toEqual([]);
  expect(run.err).toContain("REAL-ENGINE RECEIPTS: receipts unreadable: ENOENT; refusing release");
  expect(run.published).toBe(false);
});

it.each(["publish-prepared", "publish"])("%s with four engines' receipts is refused before the draft goes public", command => {
  const run = publish(command, five({ engines: ["claude", "codex", "gemini", "fuigo"] }));
  expect(run.patches).toEqual([]);
  expect(run.err).toContain("REAL-ENGINE RECEIPTS: opencode: no receipt; refusing release");
  expect(run.published).toBe(false);
});

it.each(["publish-prepared", "publish"])("%s refuses receipts whose package bytes are not the bytes being published", command => {
  const run = publish(command, five({ packageBytes: "an earlier build" }));
  expect(run.patches).toEqual([]);
  expect(run.err).toContain(`REAL-ENGINE RECEIPTS: claude: package ${INSTALLER} sha256 differs from the staged asset; refusing release`);
  expect(run.published).toBe(false);
});

it.each(["publish-prepared", "publish"])("%s refuses receipts for another RC", command => {
  const run = publish(command, five({ sha: "d".repeat(40) }));
  expect(run.patches).toEqual([]);
  expect(run.err).toContain(`REAL-ENGINE RECEIPTS: claude: receipt is for "${"d".repeat(40)}", not RC ${SHA}; refusing release`);
  expect(run.published).toBe(false);
});

it.each(["publish-prepared", "publish"])("%s publishes once all five receipts match the exact assets and RC", command => {
  const run = publish(command, five());
  expect(run.status, run.err).toBe(0);
  expect(run.patches).toHaveLength(1);
  expect(run.published).toBe(true);
});

describe.each(["publish-prepared", "publish"])("%s custody", command => {
  it.each([
    ["unavailable CI evidence", {}],
    ["a neutral custody job", custodyResponses(REPO, SHA, { custody: "neutral" })],
    ["a skipped custody job", custodyResponses(REPO, SHA, { custody: "skipped" })],
    ["a missing custody job", custodyResponses(REPO, SHA, { custody: null })],
    ["custody success for a different commit", custodyResponses(REPO, SHA, { headSha: "d".repeat(40) })],
  ])("holds a digest-matching draft with valid receipts and %s", (_label, ci) => {
    const run = publish(command, five(), ci);
    expect(run.status).toBe(1);
    expect(run.err).toContain("repository custody");
    expect(run.patches).toHaveLength(0);
    expect(run.published).toBe(false);
  });
});
