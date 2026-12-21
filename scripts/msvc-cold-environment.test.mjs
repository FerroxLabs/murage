// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A cold VsDevCmd.bat on a hosted Windows runner can take longer than a tool's own budget (nightly run 46928814695:
// nightly-scale (windows) failed at build-engine-exclusion.mjs lib.exe, spawnSync ETIMEDOUT at 60 s). Every build that runs an
// MSVC tool through VsDevCmd with a timeout must give the developer environment its own time on top of the tool's.
// One row per site (the four timed VsDevCmd callers), each through the site's own build function and the real child_process
// call; only cmd.exe is a stand-in: a script whose first call takes longer than 60 s, as a cold developer environment does.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { buildEngineExclusion, msvcCommand } from "./build-engine-exclusion.mjs";
import { buildAnchoredRead } from "./build-anchored-read.mjs";
import { buildPresenceGuard } from "./build-presence-guard.mjs";
import { buildFuigoProbe } from "./build-fuigo-probe.mjs";
import { removeTempDirSync } from "../server/testing/cleanup.ts";

const COLD_SECONDS = 65; // longer than lib.exe's (and the Fuigo probe's cl.exe) own 60 s
const NODE_VERSION = "24.0.0";
const directories = [];
afterEach(() => { for (const dir of directories.splice(0)) removeTempDirSync(dir); });

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "murage-msvc-cold-")); directories.push(dir);
  const headers = path.join(dir, "headers"), installation = path.join(dir, "vs"), tools = path.join(installation, "Common7", "Tools");
  fs.mkdirSync(headers); fs.mkdirSync(tools, { recursive: true });
  for (const name of ["node_api.h", "node_api_types.h", "js_native_api.h", "js_native_api_types.h"]) fs.writeFileSync(path.join(headers, name), "");
  fs.writeFileSync(path.join(headers, "node_version.h"), "#define NODE_MAJOR_VERSION 24\n#define NODE_MINOR_VERSION 0\n#define NODE_PATCH_VERSION 0\n");
  const vsdev = path.join(tools, "VsDevCmd.bat"); fs.writeFileSync(vsdev, "");
  const vswhere = path.join(dir, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  fs.mkdirSync(path.dirname(vswhere), { recursive: true });
  fs.writeFileSync(vswhere, `#!/bin/sh\necho '${installation}'\n`, { mode: 0o755 });
  // cmd.exe /d /s /c "call VsDevCmd.bat ... && <tool> <args>": the first call is cold; every call writes the /Fe output.
  const cmd = path.join(dir, "cmd.exe");
  fs.writeFileSync(cmd, `#!/bin/bash
printf '%s\\n' "$4" >> '${dir}/calls.log'
if [ ! -e '${dir}/warm' ]; then sleep ${COLD_SECONDS}; : > '${dir}/warm'; fi
out=$(printf '%s' "$4" | grep -o '"/Fe:\\?[^"]*"' | head -1 | sed -E 's|^"/Fe:?||; s|"$||')
if [ -n "$out" ]; then printf MZ > "$out"; fi
`, { mode: 0o755 });
  return { dir, headers, vsdev, cmd, out: path.join(dir, "out"), calls: () => fs.readFileSync(path.join(dir, "calls.log"), "utf8") };
}

const SITES = [
  ["scripts/build-engine-exclusion.mjs buildEngineExclusion (lib.exe 60 s)", async (f) =>
    buildEngineExclusion({ platform: "win32", env: { ComSpec: f.cmd }, environmentFile: f.vsdev, headerDirectory: f.headers, outputRoot: f.out })],
  ["scripts/build-anchored-read.mjs buildAnchoredRead (lib.exe 60 s)", async (f) =>
    buildAnchoredRead({ platform: "win32", arch: "x64", env: { ComSpec: f.cmd }, environmentFile: f.vsdev, headerDirectory: f.headers, outputRoot: f.out, nodeVersion: NODE_VERSION })],
  ["scripts/build-presence-guard.mjs buildPresenceGuard (lib.exe 60 s)", async (f) =>
    buildPresenceGuard({ platform: "win32", arch: "x64", env: { ComSpec: f.cmd }, environmentFile: f.vsdev, headerDirectory: f.headers, outputRoot: f.out, nodeVersion: NODE_VERSION })],
  ["scripts/build-fuigo-probe.mjs buildFuigoProbe (cl.exe 60 s)", async (f) => {
    // compile() picks the developer-environment path from the process itself, so this row runs as win32 with the fixture's vswhere and cmd.exe.
    const platform = Object.getOwnPropertyDescriptor(process, "platform"), saved = { ComSpec: process.env.ComSpec, pf: process.env["ProgramFiles(x86)"] };
    Object.defineProperty(process, "platform", { value: "win32" });
    process.env.ComSpec = f.cmd; process.env["ProgramFiles(x86)"] = f.dir;
    try { await buildFuigoProbe({ platform: "win32", arch: "x64", outputRoot: f.out }); }
    finally {
      Object.defineProperty(process, "platform", platform);
      for (const [key, name] of [["ComSpec", "ComSpec"], ["pf", "ProgramFiles(x86)"]]) { if (saved[key] === undefined) delete process.env[name]; else process.env[name] = saved[key]; }
    }
  }],
];

// The stand-in cmd.exe is a bash script using GNU grep: Linux only (nightly-scale runs this whole file on ubuntu-24.04; the build code under test is the same on every OS).
describe.runIf(process.platform === "linux")("an MSVC build through a cold Visual Studio developer environment", () => {
  it.each(SITES)("%s finishes when VsDevCmd alone takes longer than the tool's budget", { timeout: (COLD_SECONDS + 60) * 1000 }, async (_site, build) => {
    const f = fixture();
    let failure;
    try { await build(f); } catch (error) { failure = error; }
    expect(failure?.code ?? failure?.message).toBeUndefined();
    expect(f.calls()).toMatch(/^call ".*VsDevCmd\.bat" -arch=(x64|arm64) -host_arch=(x64|arm64) && (lib|cl)\.exe /);
  });
});

// The amount, on every OS: five minutes for VsDevCmd (a few seconds would pass the 65 s rows above and still time out a cold hosted runner), none when the shell already is a developer prompt.
describe("the developer environment's own budget", () => {
  it("is five minutes when VsDevCmd runs first and nothing when the shell already is a developer prompt", () => {
    const wrapped = msvcCommand("lib.exe", ["/nologo"], { env: {}, environmentFile: "C:\\VS\\Common7\\Tools\\VsDevCmd.bat", arch: "x64", hostArch: "x64" });
    const direct = msvcCommand("lib.exe", ["/nologo"], { env: { VSCMD_ARG_TGT_ARCH: "x64" }, arch: "x64", hostArch: "x64" });
    expect([wrapped.setupMs, direct.setupMs]).toEqual([300_000, 0]);
  });
});
