// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING R13E: a real-engine receipt names the staged package, so the app the canary drives must be the one
// unpacked from that package, never a separately named app dir. Driven through the real canary entry points
// (scripts/smoothness/real-engine.mjs main and scripts/release-canary/real-engine-canary.mjs). The engines and the
// scenario driver (scripts/smoothness/smooth.mjs, run relative to the working dir) are fixtures here: the driver records
// which app it was handed and writes a judged-PASS result. The package is a self-extracting stand-in for an AppImage.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { removeTempDir } from "../../server/testing/cleanup.ts";
import { FIXTURE_ENGINES, sha256 } from "./receipts-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_ENGINE = join(HERE, "../smoothness/real-engine.mjs");
const CANARY = join(HERE, "real-engine-canary.mjs");
const LEARN = join(HERE, "learn-run.mjs");
const CHECKER = join(HERE, "real-engine-receipts.mjs");
const SHA = "c".repeat(40);
const PACKAGE = "Murage-1.2.3-x86_64.AppImage";
const linux = process.platform === "linux";
const temps = [];
afterEach(async () => { for (const dir of temps.splice(0)) await removeTempDir(dir); });

const FAKE_SMOOTH = `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const meta = JSON.parse(readFileSync(join(process.env.SMOOTH_APP_DIR, "resources/app/package.json"), "utf8"));
appendFileSync(join(process.cwd(), "ran.jsonl"), JSON.stringify({ engine: process.env.SMOOTH_REAL_ENGINE, marker: meta.marker }) + "\\n");
writeFileSync(join(process.env.SMOOTH_OUT, "results-" + process.env.SMOOTH_LABEL + ".json"), JSON.stringify({ rigVersion: "5.10", phase: "finished",
  mode: "packaged", engines: "real", tree: process.env.TREE_SHA, preflight: { ok: true }, all: { serverExits: 0 }, scenarios: { boot: { healthy: { p90: 100 } },
  realEngine: { engine: process.env.SMOOTH_REAL_ENGINE, cards: 1, steers: 1, stopped: 1, stopMs: 50, completed: 1 } } }));
`;

/** A working dir with the fixture driver, five signed-in fixture engines, the staged package and a separate local app.
 * `builtFrom`: package it as release.yml does, no murageSourceSha, only the UI build's record of its commit. */
function rig({ builtFrom } = {}) {
  const root = mkdtempSync(join(tmpdir(), "re-canary-"));
  temps.push(root);
  const put = (path, text, mode) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); if (mode) chmodSync(join(root, path), mode); };
  put("scripts/smoothness/smooth.mjs", FAKE_SMOOTH);
  for (const engine of FIXTURE_ENGINES) put(`bin/${engine}`, `#!/bin/sh\necho "${engine} 9.9.9"\n`, 0o755);
  put("home/.codex/auth.json", "{}"); put("home/.local/share/opencode/auth.json", "{}");
  const app = marker => JSON.stringify({ murageSourceSha: SHA, marker });
  const signed = builtFrom ? JSON.stringify({ marker: "signed" }) : app("signed");
  const record = builtFrom ? `printf '%s' '${JSON.stringify({ commit: builtFrom })}' > squashfs-root/resources/ui/build-commit.json\n` : "";
  put(`staged/${PACKAGE}`, `#!/bin/sh\n[ "$1" = --appimage-extract ] || exit 1\nmkdir -p squashfs-root/resources/app squashfs-root/resources/ui\nprintf '%s' '${signed}' > squashfs-root/resources/app/package.json\n${record}`, 0o755);
  put("local/resources/app/package.json", app("local"));
  const env = { ...process.env, PATH: `${join(root, "bin")}${delimiter}${process.env.PATH}`, HOME: join(root, "home"), CLAUDE_CODE_OAUTH_TOKEN: "fixture",
    GEMINI_API_KEY: "fixture", FUIGO_API_KEY: "fixture", TREE_SHA: SHA, SMOOTH_APP_DIR: join(root, "local") };
  delete env.GITHUB_SHA;
  const ran = () => existsSync(join(root, "ran.jsonl")) ? readFileSync(join(root, "ran.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  return { root, env, ran, packageFile: join(root, "staged", PACKAGE), packageHash: sha256(readFileSync(join(root, "staged", PACKAGE))) };
}

test.runIf(linux)("the canary drives the app unpacked from the package its receipt names, not a separately named app dir", () => {
  const { root, env, ran, packageFile, packageHash } = rig();
  const out = join(root, "out");
  const run = spawnSync(process.execPath, [REAL_ENGINE, "claude"], { cwd: root, env: { ...env, SMOOTH_OUT: out, SMOOTH_PACKAGE_FILE: packageFile }, encoding: "utf8" });
  expect(ran()).toEqual([{ engine: "claude", marker: "signed" }]);
  const receipt = JSON.parse(readFileSync(join(out, "real-engine-claude.json"), "utf8"));
  const evidence = JSON.parse(readFileSync(join(out, "evidence-real-engine-claude.json"), "utf8"));
  expect(evidence.package).toEqual({ name: PACKAGE, sha256: packageHash });
  expect(receipt).toMatchObject({ pass: true, rc_sha: SHA, os: "linux", package: { name: PACKAGE, sha256: packageHash } });
  expect(run.status).toBe(0);
});

test.runIf(linux)("one command runs all five engines on the staged package and its receipts pass the release check", () => {
  const { root, env, ran, packageFile, packageHash } = rig();
  const receipts = join(root, "receipts");
  // On the train without the wrapper, invoke the actual single-engine runner.
  const command = existsSync(CANARY) ? [CANARY, packageFile, receipts] : [REAL_ENGINE, FIXTURE_ENGINES[0]];
  const run = spawnSync(process.execPath, command, { cwd: root, env: { ...env, SHA, SMOOTH_PACKAGE_FILE: packageFile, SMOOTH_OUT: receipts }, encoding: "utf8" });
  expect(ran()).toEqual(FIXTURE_ENGINES.map(engine => ({ engine, marker: "signed" })));
  expect(run.stdout).toContain(`REAL-ENGINE CANARY: 5/5 engines passed on ${PACKAGE}`);
  expect(run.status).toBe(0);
  writeFileSync(join(root, "SHA256SUMS"), `${packageHash}  ${PACKAGE}\n`);
  const check = spawnSync(process.execPath, [CHECKER, receipts, join(root, "SHA256SUMS")], { env: { ...process.env, SHA }, encoding: "utf8" });
  expect(check.stdout).toContain("REAL-ENGINE RECEIPTS: all five real engines passed");
  expect(check.status).toBe(0);
});

test.runIf(linux)("a signed release package, which records its commit only in ui/build-commit.json, gets five passing receipts", () => {
  const { root, env, ran, packageFile } = rig({ builtFrom: SHA });
  const run = spawnSync(process.execPath, [CANARY, packageFile, join(root, "receipts")], { cwd: root, env: { ...env, SHA }, encoding: "utf8" });
  expect(ran()).toEqual(FIXTURE_ENGINES.map(engine => ({ engine, marker: "signed" })));
  expect(run.stdout).toContain(`REAL-ENGINE CANARY: 5/5 engines passed on ${PACKAGE}`);
  expect(run.status).toBe(0);
});

test.runIf(linux)("a signed release package built from another commit runs no engine and passes none", () => {
  const { root, env, ran, packageFile } = rig({ builtFrom: "d".repeat(40) });
  const run = spawnSync(process.execPath, [CANARY, packageFile, join(root, "receipts")], { cwd: root, env: { ...env, SHA }, encoding: "utf8" });
  expect(ran()).toEqual([]);
  expect(run.stdout).toContain(`REAL-ENGINE CANARY: 0/5 engines passed on ${PACKAGE}`);
  expect(run.status).toBe(1);
});

test.runIf(linux)("the learn runner boots a signed release package of the RC and refuses one built from another commit", () => {
  const { root, env } = rig();
  const app = join(root, "signed-app"), boots = join(root, "boots");
  mkdirSync(join(app, "resources/ui"), { recursive: true });
  writeFileSync(join(app, "version"), "38.0.0\n");
  writeFileSync(join(app, "resources/package.json"), JSON.stringify({ name: "murage", version: "1.2.3" }));
  writeFileSync(join(app, "murage"), `#!/bin/sh\necho boot >> "${boots}"\nexit 1\n`, { mode: 0o755 });
  const learn = commit => {
    writeFileSync(join(app, "resources/ui/build-commit.json"), JSON.stringify({ commit }));
    return spawnSync(process.execPath, [LEARN, "codex"], { cwd: root, env: { ...env, LEARN_APP_DIR: app, LEARN_OUT: join(root, "learn") }, encoding: "utf8" });
  };
  expect(learn("d".repeat(40)).stdout).toMatch(/^LEARN-SCENARIO FAIL packaged .* does not match TREE_SHA$/m);
  expect(existsSync(boots)).toBe(false);
  learn(SHA);
  expect(existsSync(boots)).toBe(true);
});

test.runIf(linux)("the canary refuses another OS's package or a short sha before running anything", () => {
  const { root, env, ran, packageFile } = rig();
  const zip = join(root, "staged", "Murage-1.2.3-arm64.zip");
  writeFileSync(zip, "zip");
  const other = spawnSync(process.execPath, [CANARY, zip, join(root, "receipts")], { cwd: root, env: { ...env, SHA }, encoding: "utf8" });
  expect(other.stderr).toContain("Murage-1.2.3-arm64.zip is not the linux package");
  expect(other.status).toBe(2);
  const short = spawnSync(process.execPath, [CANARY, packageFile, join(root, "receipts")], { cwd: root, env: { ...env, SHA: "c".repeat(12) }, encoding: "utf8" });
  expect(short.stderr).toContain("SHA is not the 40-hex RC sha");
  expect(short.status).toBe(2);
  expect(ran()).toEqual([]);
});

test.runIf(linux)("--preflight names each sign-in still missing on this machine and runs nothing", () => {
  const { root, env, ran } = rig();
  const without = { ...env };
  delete without.GEMINI_API_KEY; delete without.GOOGLE_API_KEY;
  const run = spawnSync(process.execPath, [CANARY, "--preflight"], { cwd: root, env: without, encoding: "utf8" });
  expect(run.stdout).toContain("claude: ready");
  expect(run.stdout).toContain("gemini: missing GEMINI_API_KEY or GOOGLE_API_KEY");
  expect(run.status).toBe(1);
  expect(ran()).toEqual([]);
});

// Helper level only: the Windows path itself needs a Windows canary machine (no HOME, engines are PATHEXT shims).
test("on Windows the engines' .cmd/.exe shims and USERPROFILE sign-ins count", async () => {
  const { prerequisites } = await import("../smoothness/real-engine.mjs");
  const env = { Path: "tools;npm", PATHEXT: ".EXE;.CMD", USERPROFILE: "profile" };
  const on = { platform: "win32", executable: file => [join("npm", "claude.cmd"), join("tools", "codex.exe")].includes(file),
    exists: file => file === join("profile", ".codex/auth.json") };
  expect(prerequisites("claude", { ...env, CLAUDE_CODE_OAUTH_TOKEN: "fixture" }, on)).toEqual([]);
  expect(prerequisites("codex", env, on)).toEqual([]);
  expect(prerequisites("gemini", env, on)).toEqual(["gemini binary on PATH", "GEMINI_API_KEY or GOOGLE_API_KEY"]);
});

// Helper level only: the macOS and Windows unpack paths need those canary machines; this pins the commands they run.
test("macOS unpacks the zip with ditto, Windows installs the NSIS package silently into the unpack dir", async () => {
  const { unpackPackage } = await import("../smoothness/real-engine.mjs");
  const calls = [];
  const spawn = (command, args) => { calls.push([command, ...args]); return { status: 0 }; };
  const exists = file => [join("u", "Murage.app/Contents/Resources"), join("w", "Murage.exe")].includes(file);
  expect(unpackPackage(join("s", "Murage-1.2.3-arm64.zip"), "u", { platform: "darwin", spawn, exists })).toBe(join("u", "Murage.app"));
  expect(unpackPackage(join("s", "Murage-1.2.3-setup.exe"), "w", { platform: "win32", spawn, exists })).toBe("w");
  expect(calls).toEqual([["ditto", "-x", "-k", join("s", "Murage-1.2.3-arm64.zip"), "u"], [join("s", "Murage-1.2.3-setup.exe"), "/S", "/D=w"]]);
  expect(() => unpackPackage(join("s", "Murage-1.2.3-setup.exe"), "v", { platform: "win32", spawn, exists })).toThrow("did not unpack");
  expect(() => unpackPackage(join("s", "Murage-1.2.3-setup.exe"), "a b", { platform: "win32", spawn, exists })).toThrow("has a space");
  expect(() => unpackPackage(join("s", "Murage-1.2.3-arm64.dmg"), "u", { platform: "darwin", spawn, exists })).toThrow("is not the darwin package");
});
