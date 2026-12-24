import { removeTempDirSync } from "../server/testing/cleanup.ts";
import { it } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { buildPresenceGuard } from "./build-presence-guard.mjs";
import { buildAnchoredRead } from "./build-anchored-read.mjs";
import { nativeSourceFiles } from "./qualification/notify/native-provenance.mjs";
import { createHash } from "node:crypto";

// H252 WINSTART: every Windows addon linked with /DELAYLOAD:node.exe must compile in a delay-load hook that resolves node.exe to the
// running executable. Inside the packaged app there is no node.exe: without the hook the first napi_* call throws 0xC06D007E and,
// with no crash handler connected, Murage.exe exits 0xFFFF7003 about 2 s after launch. Each row drives the real build function,
// takes the source list it hands cl.exe, and runs the hook those sources define against a tiny SDK shim on this builder.
const SITES = [
  { addon: "presence-guard", build: buildPresenceGuard },
  { addon: "anchored-read", build: buildAnchoredRead },
];

function runBuild(build, platform = "win32") {
  const headerDirectory = path.resolve("fixture headers"), outputRoot = path.resolve("fixture output");
  const files = new Map(), calls = [];
  for (const name of ["node_api.h", "node_api_types.h", "js_native_api.h", "js_native_api_types.h"]) files.set(path.join(headerDirectory, name), name);
  files.set(path.join(headerDirectory, "node_version.h"), "#define NODE_MAJOR_VERSION 24\n#define NODE_MINOR_VERSION 20\n#define NODE_PATCH_VERSION 0\n");
  const io = { existsSync: f => files.has(f), readFileSync: (f, e) => files.has(f) ? (e ? String(files.get(f)) : Buffer.from(files.get(f))) : readFileSync(f, e),
    writeFileSync: (f, s) => files.set(f, s), mkdirSync: () => {}, rmSync: f => files.delete(f) };
  const exec = (command, args) => { calls.push([command, args]); if (command === "cl.exe") files.set(args.find(a => a.startsWith("/Fe")).slice(3), "PE"); };
  const receipts = build({ io, exec, headerDirectory, outputRoot, nodeVersion: "24.20.0", arch: "x64", env: { VSCMD_ARG_TGT_ARCH: "x64" }, platform });
  return { calls, receipts };
}

function clSources(build) {
  const { calls } = runBuild(build);
  const cl = calls.find(([command]) => command === "cl.exe")[1];
  assert.ok(cl.includes("/DELAYLOAD:node.exe"), "the row is a delay-loaded node.exe import");
  return cl.filter(arg => /\.(c|cc|cpp)$/i.test(arg) && existsSync(arg));
}

function runHook(source) {
  const root = mkdtempSync(join(tmpdir(), "addon-host-hook-"));
  try {
    writeFileSync(join(root, "windows.h"), `
#pragma once
#include <stddef.h>
#include <strings.h>
#define WINAPI
#define _stricmp strcasecmp
typedef void (*FARPROC)(void);
typedef void *HMODULE;
HMODULE GetModuleHandleW(const void *name);
`);
    writeFileSync(join(root, "delayimp.h"), `
#pragma once
#include <windows.h>
typedef struct { const char *szDll; } DelayLoadInfo, *PDelayLoadInfo;
typedef FARPROC (WINAPI *PfnDliHook)(unsigned, PDelayLoadInfo);
enum { dliStartProcessing, dliNotePreLoadLibrary, dliNotePreGetProcAddress, dliFailLoadLib };
`);
    writeFileSync(join(root, "main.c"), `
#include <assert.h>
#include <delayimp.h>
extern const PfnDliHook __pfnDliNotifyHook2;
static char executable;
HMODULE GetModuleHandleW(const void *name) { assert(name == NULL); return &executable; }
int main(void) {
  DelayLoadInfo info = { "node.exe" };
  assert(__pfnDliNotifyHook2(dliNotePreLoadLibrary, &info) == (FARPROC)&executable);
  info.szDll = "kernel32.dll";
  assert(__pfnDliNotifyHook2(dliNotePreLoadLibrary, &info) == NULL);
}
`);
    const binary = join(root, "hook-test");
    execFileSync("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-I", root, source, join(root, "main.c"), "-o", binary], { timeout: 30000 });
    return execFileSync(binary, [], { timeout: 5000, encoding: "utf8" });
  } finally { removeTempDirSync(root); }
}

for (const { addon, build } of SITES) {
  it.skipIf(process.platform === "win32")(`${addon}: the Windows build compiles in a hook that resolves node.exe to the running executable`, () => {
    const hooks = clSources(build).filter(file => /__pfnDliNotifyHook2\s*=/.test(readFileSync(file, "utf8")));
    assert.equal(hooks.length, 1, `${addon} cl.exe sources define exactly one delay-load hook`);
    assert.equal(runHook(hooks[0]), "");
  });
}

// The CI provenance check recomputes the receipt's source digest; it must name the same files as the builder, hook included.
for (const platform of ["win32"]) {
  it(`presence-guard ${platform}: the provenance source list hashes to the builder's receipt`, () => {
    const { receipts } = runBuild(buildPresenceGuard, platform);
    const digest = createHash("sha256");
    for (const file of nativeSourceFiles("presence", platform)) digest.update(readFileSync(path.join(import.meta.dirname, "..", file)));
    const expected = digest.digest("hex");
    assert.ok(receipts.length > 0);
    for (const receipt of receipts) assert.equal(receipt.sourceSha256, expected);
  });
}
